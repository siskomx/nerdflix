// The 3D scene at the top of the project page: the server, and the screens it feeds.
// Rebuild scene.js after a change, from a folder that has three and esbuild installed:
//   npx esbuild <repo>/docs/site/scene.src.js --bundle --minify --format=esm --outfile=<repo>/docs/site/scene.js
import {
  BoxGeometry, Color, DirectionalLight, ExtrudeGeometry, Group, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PCFShadowMap, PerspectiveCamera, PlaneGeometry, PMREMGenerator, Scene, ShadowMaterial,
  Shape, ShapeGeometry, SRGBColorSpace, TextureLoader, Vector3, WebGLRenderer,
} from "three";

const stage = document.querySelector(".screens");
const still = matchMedia("(prefers-reduced-motion: reduce)");
const canvas = document.createElement("canvas");
canvas.setAttribute("aria-hidden", "true");

const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
const scene = new Scene();
const camera = new PerspectiveCamera(26, 1, 0.1, 60);
const home = new Group();
scene.add(home);

// A few soft lights to reflect, so the dark cases read as glass and metal.
const studio = new Scene();
for (const [x, y, z, w, h, power] of [[0, 6, 2, 8, 3, 5], [-7, 3, 3, 2, 5, 4], [7, 2, 4, 2, 4, 2.5]]) {
  const lamp = new Mesh(new BoxGeometry(w, h, 0.2), new MeshBasicMaterial({ color: new Color(power, power, power) }));
  lamp.position.set(x, y, z);
  lamp.lookAt(0, 0, 0);
  studio.add(lamp);
}
scene.environment = new PMREMGenerator(renderer).fromScene(studio, 0.06).texture;

scene.add(new HemisphereLight(0xffffff, 0xffc9d0, 0.7));
const sun = new DirectionalLight(0xffffff, 2.4);
sun.position.set(-3.5, 7, 5);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.radius = 7;
sun.shadow.normalBias = 0.03;
Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -4, far: 22 });
scene.add(sun);
const floor = new Mesh(new PlaneGeometry(40, 40), new ShadowMaterial({ color: 0x4a1424, opacity: 0.3 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

const ink = new MeshStandardMaterial({ color: 0x15131d, roughness: 0.32, metalness: 0.55 });
const metal = new MeshStandardMaterial({ color: 0xb9b6c2, roughness: 0.35, metalness: 0.85 });
const paper = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.45 });

function rounded(w, h, r) {
  const s = new Shape(), x = w / 2, y = h / 2;
  s.moveTo(-x + r, -y).lineTo(x - r, -y).absarc(x - r, -y + r, r, -Math.PI / 2, 0);
  s.lineTo(x, y - r).absarc(x - r, y - r, r, 0, Math.PI / 2);
  s.lineTo(-x + r, y).absarc(-x + r, y - r, r, Math.PI / 2, Math.PI);
  s.lineTo(-x, -y + r).absarc(-x + r, -y + r, r, Math.PI, Math.PI * 1.5);
  return s;
}

function slab(w, h, d, r, material) {
  const bevel = Math.min(d * 0.3, 0.03);
  const geometry = new ExtrudeGeometry(rounded(w - bevel * 2, h - bevel * 2, r), {
    depth: d - bevel * 2, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 4, curveSegments: 14,
  });
  geometry.translate(0, 0, -d / 2 + bevel);
  const mesh = new Mesh(geometry, material);
  mesh.castShadow = true;
  return mesh;
}

const loader = new TextureLoader();
/** A device body with a screenshot on its front. */
async function screen(file, w, h, { frame = 0.05, depth = 0.08, corner = 0.05 } = {}) {
  const texture = await loader.loadAsync(new URL(file, import.meta.url).href);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  const glass = new ShapeGeometry(rounded(w, h, corner), 14);
  const at = glass.attributes.position, uv = glass.attributes.uv;
  for (let i = 0; i < at.count; i++) uv.setXY(i, at.getX(i) / w + 0.5, at.getY(i) / h + 0.5);
  const body = new Group(), face = new Mesh(glass, new MeshBasicMaterial({ map: texture }));
  face.position.z = depth / 2 + 0.002;
  body.add(slab(w + frame * 2, h + frame * 2, depth, corner + frame * 0.7, ink), face);
  return body;
}

function put(object, x, y, z, turn = 0, lean = 0) {
  object.position.set(x, y, z);
  object.rotation.set(lean, turn, 0, "YXZ");
  home.add(object);
  return object;
}

async function build() {
  const [tv, guide, phone, tablet] = await Promise.all([
    screen("library.webp", 4.0, 2.5, { frame: 0.06, depth: 0.1 }),
    screen("guide.webp", 1.92, 1.2, { frame: 0.05, depth: 0.05 }),
    screen("phone.webp", 0.62, 1.24, { frame: 0.035, depth: 0.075, corner: 0.09 }),
    screen("lyrics.webp", 1.44, 0.9, { frame: 0.07, depth: 0.06, corner: 0.04 }),
  ]);

  put(tv, -0.2, 1.72, -1.1);
  for (const x of [-1.35, 0.95]) {
    const foot = slab(0.09, 0.44, 0.7, 0.03, ink);
    put(foot, x, 0.2, -1.1);
  }

  const laptop = new Group();
  const base = slab(2.02, 1.3, 0.07, 0.07, metal);
  base.rotation.x = -Math.PI / 2;
  base.position.set(0, 0.04, 0.65);
  const keys = new Mesh(new PlaneGeometry(1.7, 0.56), ink);
  keys.rotation.x = -Math.PI / 2;
  keys.position.set(0, 0.078, 0.42);
  const pad = new Mesh(new PlaneGeometry(0.62, 0.36), new MeshStandardMaterial({ color: 0xa19eac, roughness: 0.5, metalness: 0.6 }));
  pad.rotation.x = -Math.PI / 2;
  pad.position.set(0, 0.078, 0.98);
  guide.position.set(0, 0.7, -0.14);
  guide.rotation.x = -0.22;
  laptop.add(base, keys, pad, guide);
  put(laptop, 2.35, 0, 0.35, -0.42);

  put(tablet, -2.55, 0.53, 0.35, 0.5, -0.24);
  put(phone, -1.12, 0.68, 1.15, 0.24, -0.16);

  // The server: a small box with the logo, in the middle of it all.
  const box = slab(0.92, 0.62, 0.92, 0.12, paper);
  const logo = new Group();
  const n = new Shape();
  // The same outline as logo.svg, y flipped.
  n.moveTo(11, -7).lineTo(20, -7).lineTo(39, -32).lineTo(39, -7).lineTo(49, -7).quadraticCurveTo(58, -7, 58, -16)
    .lineTo(58, -40).quadraticCurveTo(58, -49, 49, -49).lineTo(40, -49).lineTo(21, -24).lineTo(21, -49).lineTo(11, -49)
    .quadraticCurveTo(2, -49, 2, -40).lineTo(2, -16).quadraticCurveTo(2, -7, 11, -7);
  const mark = new Mesh(new ShapeGeometry(n), new MeshBasicMaterial({ color: 0xff3a52 }));
  mark.scale.setScalar(0.0062);
  mark.position.set(-0.186, 0.174, 0.462);
  logo.add(box, mark);
  put(logo, 0.42, 0.32, 0.95, -0.12);
}

const target = new Vector3(0, 1.2, 0), corner = new Vector3();
let turn = 0, goal = 0, pull = 0, seen = true, width = 0, frame = 0, ready = false;

function resize() {
  const w = stage.clientWidth;
  if (!w) return;
  width = w;
  const h = canvas.clientHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  // Move back on narrow screens until the whole room fits.
  const half = Math.tan((camera.fov * Math.PI) / 360);
  const distance = Math.max(3.3 / half / 2, 3.35 / (half * camera.aspect)) + 1;
  camera.position.set(0, 1.12 + distance * 0.17, distance);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  // The red wall meets the white floor just behind the TV.
  corner.set(0, 0, -1.9).project(camera);
  stage.style.setProperty("--seam", `${((1 - corner.y) / 2) * h}px`);
  draw();
}

function draw() {
  home.rotation.y = turn;
  renderer.render(scene, camera);
}

function step() {
  frame = 0;
  turn += (goal + pull - turn) * 0.07;
  draw();
  if (seen && Math.abs(goal + pull - turn) > 0.0004) wake();
}
function wake() {
  if (ready && seen && !frame) frame = requestAnimationFrame(step);
}
const clamp = (v, most) => Math.max(-most, Math.min(most, v));

let from = null;
canvas.addEventListener("pointerdown", (e) => { from = { x: e.clientX, pull }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointermove", (e) => {
  if (!from) return;
  pull = clamp(from.pull + ((e.clientX - from.x) / width) * 2, 0.55);
  if (still.matches) turn = pull;
  wake();
});
for (const end of ["pointerup", "pointercancel"]) canvas.addEventListener(end, () => { from = null; });
addEventListener("pointermove", (e) => {
  if (still.matches || from || e.pointerType !== "mouse") return;
  goal = (e.clientX / innerWidth - 0.5) * 0.22;
  wake();
}, { passive: true });
new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; wake(); }).observe(stage);
canvas.addEventListener("webglcontextlost", () => { stage.classList.remove("live"); canvas.remove(); });

await build();
stage.append(canvas);
stage.classList.add("live");
ready = true;
if (!still.matches) turn = -0.5; // turns to face the visitor once, on arrival
new ResizeObserver(resize).observe(stage);
resize();
wake();
