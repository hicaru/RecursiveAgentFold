import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './src/index.js';

export default function subagents(pi: ExtensionAPI): void {
  extension(pi, { subagentsOnly: true });
}
