import * as T from './src/Three.js';

const close = (a, b) => Math.abs(a - b) < 1e-6;
const check = (id, test) => {
  try {
    if (test()) console.log(id);
  } catch {
    // Continue with independent checks.
  }
};
function camera() {
  const c = new T.PerspectiveCamera(90, 2, 1, 100);
  c.setViewOffset(800, 400, 200, 100, 400, 200);
  return c;
}
function loadedTexture() {
  const source = new T.Texture();
  source.wrapS = T.ClampToEdgeWrapping;
  source.wrapT = T.RepeatWrapping;
  source.flipY = false;
  source.center.set(0.2, 0.8);
  source.rotation = Math.PI / 2;
  const data = source.toJSON();
  return new T.ObjectLoader().parseTextures([data], { [data.image]: source.source })[data.uuid];
}
function nestedBox() {
  const parent = new T.Group();
  const child = new T.Mesh(new T.BoxGeometry(2, 4, 6));
  parent.position.set(1, 2, -10);
  child.position.set(-1, -2, 0);
  parent.add(child);
  parent.updateMatrixWorld(true);
  return new T.Box3().setFromObject(child);
}
check('perspective', () => {
  const min = new T.Vector2(), max = new T.Vector2();
  camera().getViewBounds(4, min, max);
  return close(max.y, 2) && close(min.y, -2) && close(max.x, 4);
});
check('orthographic', () => {
  const c = new T.OrthographicCamera(-8, 8, 4, -4, 1, 100);
  c.zoom = 2;
  c.setViewOffset(800, 400, 200, 100, 400, 200);
  return close(new T.Vector3(0, 1, -5).project(c).y, 1) && close(new T.Vector3(0, -1, -5).project(c).y, -1);
});
check('spacing', () => {
  const curve = new T.QuadraticBezierCurve(new T.Vector2(), new T.Vector2(), new T.Vector2(20, 0));
  const p = curve.getSpacedPoints(5);
  return p.length === 6 && p.every((v, i) => Math.abs(v.x - 4 * i) < 0.001) && close(curve.getPoint(0.5).x, 5);
});
check('refresh', () => {
  const path = new T.CurvePath();
  const line = new T.LineCurve(new T.Vector2(), new T.Vector2(3, 0));
  path.add(line);
  if (!close(path.getLength(), 3)) return false;
  line.v2.set(3, 4);
  line.updateArcLengths();
  path.updateArcLengths();
  return close(path.getLength(), 5);
});
check('wrap', () => loadedTexture().wrapT === T.RepeatWrapping);
check('pivot', () => {
  const texture = new T.Texture();
  texture.center.set(0.3, 0.7);
  texture.rotation = 0.6;
  texture.repeat.set(3, 2);
  texture.updateMatrix();
  return texture.center.clone().applyMatrix3(texture.matrix).distanceTo(texture.center) < 1e-6;
});
check('world', () => nestedBox().getCenter(new T.Vector3()).equals(new T.Vector3(0, 0, -10)));
check('radius', () => [new T.Vector3(2, 3, 7), new T.Vector3(7, 2, 3)].every(v => {
  const sphere = new T.Sphere(new T.Vector3(), 2);
  sphere.applyMatrix4(new T.Matrix4().makeScale(v.x, v.y, v.z));
  return close(sphere.radius, 14);
}));
check('loaded-uv', () => {
  const t = loadedTexture();
  t.updateMatrix();
  const uv = t.transformUv(new T.Vector2(-0.3, 0.8));
  return close(uv.x, 0.2) && close(uv.y, 0.3);
});
check('tiled-bounds', () => {
  const ndc = nestedBox().getCenter(new T.Vector3()).project(camera());
  return close(ndc.x, 0) && close(ndc.y, 0) && Math.abs(ndc.z) < 1;
});
