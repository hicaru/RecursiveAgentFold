import type { AssistantMessage, ImageContent, Message } from '@earendil-works/pi-ai';
import { defaultEstimator, truncateToTokens, type ChatMessage } from '@raf/engine/source';
import { supportsExplicitCacheBlocks, toEngineResponse, toEngineUsage, toPiMessages, type ChatModel } from './llm.js';

const BASE_GROWTH = 32_768;
const MAX_GROWTH = 131_072;
const MAX_EXCHANGES = 24;
const MAX_IMAGES = 24;
const MAX_ENCODED_CHARS = 16 * 1024 * 1024;
const IMAGE_RESERVE = 2048;

function growthBudget(model: ChatModel, baseTokens: number): number {
  // Limit extra cache reads to one fifth of the price of a cold base request.
  const { input, cacheRead } = model.cost;
  if (!(cacheRead > 0 && input > cacheRead)) return BASE_GROWTH;
  return Math.min(MAX_GROWTH, Math.floor(baseTokens * 0.2 * input / cacheRead));
}

function fitsImages(images: readonly ImageContent[]): boolean {
  return images.length <= MAX_IMAGES && images.reduce((n, image) => n + image.data.length, 0) <= MAX_ENCODED_CHARS;
}

function attachImages(messages: Message[], images: readonly ImageContent[]): void {
  const tail = messages.at(-1);
  if (images.length === 0 || tail?.role !== 'user') return;
  const blocks = typeof tail.content === 'string' ? [{ type: 'text' as const, text: tail.content }] : tail.content;
  tail.content = [...blocks, ...images];
}

type Continuation = NonNullable<ChatMessage['continuation']>;

export interface RootResult {
  readonly name: string;
  readonly text: string;
  readonly isError: boolean;
}

/** Keep each native call paired with its own result when the engine shortens a batch. */
function boundedResults(results: readonly RootResult[], observation: string): readonly RootResult[] {
  if (results.length === 1 && results[0]) return [{ ...results[0], text: observation }];
  const sizes = results.map((r) => defaultEstimator.count(r.text));
  const total = sizes.reduce((n, size) => n + size, 0);
  const budget = defaultEstimator.count(observation);
  if (total <= budget) return results;
  return results.map((result, i) => {
    const share = Math.max(1, Math.floor((sizes[i] ?? 0) * budget / total));
    return { ...result, text: truncateToTokens(result.text, share).text };
  });
}

interface SentRequest {
  readonly messages: readonly Message[];
  readonly step: number;
  readonly references: string;
  readonly exchanges: number;
  readonly baseTokens: number;
  readonly images: readonly ImageContent[];
  readonly expectedRead: number;
}

/** Keep only the current turn in memory. The engine still folds every step for checkpoints. */
export class RootWindow {
  private sent?: SentRequest;
  private reply?: AssistantMessage;

  clear(): void {
    this.sent = undefined;
    this.reply = undefined;
  }

  accept(message: AssistantMessage, step: number): void {
    const sent = this.sent;
    if (!sent || sent.step !== step || (message.stopReason !== 'stop' && message.stopReason !== 'toolUse')) {
      this.clear();
      return;
    }
    // Stop growing a transcript when the provider did not reuse most of its prefix.
    if (message.usage.cacheRead < sent.expectedRead * 0.75) {
      this.clear();
      return;
    }
    // Pi overwrites the event object when RAF returns its display and tool blocks.
    this.reply = { ...message, content: message.content.map((block) => ({ ...block })) };
  }

  prepare(
    prepared: readonly ChatMessage[], model: ChatModel, resultImages: readonly ImageContent[] = [],
    results: readonly RootResult[] = [],
  ): Message[] {
    const user = prepared[1];
    const part = user?.continuation;
    const sent = this.sent;
    const reply = this.reply;
    this.clear();
    const images = model.input?.includes('image') ? resultImages : [];
    const enabled = part && !supportsExplicitCacheBlocks(model) && model.contextWindow > 0;
    if (enabled && sent && reply && sent.step + 1 === part.step && sent.messages[0]?.content === prepared[0]?.content &&
        reply.model === model.id && reply.provider === model.provider && reply.api === model.api) {
      const next = this.append(sent, reply, part, model, results, images);
      if (next) return next;
    }
    const messages = toPiMessages(prepared, model);
    attachImages(messages, images);
    if (!enabled) return messages;
    const tail = messages.at(-1);
    const retained = tail?.role === 'user' && Array.isArray(tail.content)
      ? tail.content.filter((item) => item.type === 'image') : [];
    if (fitsImages(retained)) {
      this.sent = {
        messages: messages.slice(), step: part.step, references: part.references, images: retained,
        exchanges: 0, baseTokens: 0, expectedRead: 0,
      };
    }
    return messages;
  }

  private append(
    sent: SentRequest, reply: AssistantMessage, part: Continuation, model: ChatModel, results: readonly RootResult[],
    images: readonly ImageContent[],
  ): Message[] | undefined {
    if (part.observation === undefined || sent.exchanges >= MAX_EXCHANGES) return;
    const usage = toEngineUsage(reply.usage);
    const discount = model.cost.cacheRead > 0 && model.cost.cacheRead < model.cost.input;
    if (usage.promptTokens <= 0 || (!discount && usage.cachedTokens === 0)) return;
    const observation = part.observation;
    const calls = reply.content.filter((block) => block.type === 'toolCall');
    const paired = calls.length > 0 && calls.length === results.length && results.every((result, i) =>
      result.name === calls[i]?.name);
    const updates = part.references === sent.references ? ''
      : part.references || '\n\nNo additional documents, board findings, or stored reports remain.';
    if (!fitsImages(images)) return;
    const retained = [...sent.images];
    const indices = images.map((image) => {
      const index = retained.findIndex((prior) => prior.mimeType === image.mimeType && prior.data === image.data);
      return index < 0 ? retained.push(image) : index + 1;
    });
    if (!fitsImages(retained)) return;
    const fresh = retained.slice(sent.images.length);
    const mapping = fresh.length === images.length ? ''
      : `\nTool images in result order: ${indices.map((n) => `#${n}`).join(', ')}. Count images from 1 in this conversation.`;
    const step = `**[Step ${sent.step}]**`;
    const content = [paired ? step : `${step}\n**Observation:**\n${observation}`, mapping, updates, `\n\n${part.instruction}`].join('');
    const added = usage.completionTokens + defaultEstimator.count(content) + (paired ? defaultEstimator.count(observation) : 0)
      + fresh.length * IMAGE_RESERVE;
    const baseTokens = sent.baseTokens || usage.promptTokens;
    // Actual usage includes all earlier images. Estimate only the pending exchange.
    if (usage.promptTokens - baseTokens + added > growthBudget(model, baseTokens) || usage.promptTokens + 2 * added > model.contextWindow * 0.75) return;

    // Keep the provider reply intact. Use RAF text for mixed calls without a complete result set.
    const timestamp = Date.now();
    const assistant: AssistantMessage = calls.length > 0 && !paired
      ? { ...reply, content: [{ type: 'text', text: toEngineResponse(reply).text }], stopReason: 'stop' }
      : reply;
    const messages: Message[] = [...sent.messages, assistant];
    if (paired) {
      for (const [i, result] of boundedResults(results, observation).entries()) {
        const call = calls[i];
        if (!call) return;
        messages.push({
          role: 'toolResult', toolCallId: call.id, toolName: call.name, timestamp,
          content: [{ type: 'text', text: result.text }], isError: result.isError,
        });
      }
    }
    messages.push({ role: 'user', content, timestamp });
    attachImages(messages, fresh);
    this.sent = {
      messages: messages.slice(), step: part.step, references: part.references, images: retained,
      exchanges: sent.exchanges + 1, baseTokens, expectedRead: usage.promptTokens,
    };
    return messages;
  }
}
