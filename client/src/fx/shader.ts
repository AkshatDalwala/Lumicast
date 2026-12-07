// Runs one fragment shader on a canvas. Draws only while it is on screen, lowers its resolution on slow graphics
// hardware, and draws a single still frame when the person asked for reduced motion.
const VERT = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";
export const stillMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface ShaderOptions {
  /** Longest side of the drawing buffer in pixels. */
  maxPx: number;
  init?: (gl: WebGLRenderingContext, at: (name: string) => WebGLUniformLocation | null) => void;
  /** Sets the uniforms of one frame. `dt` is in seconds. */
  frame: (gl: WebGLRenderingContext, at: (name: string) => WebGLUniformLocation | null, time: number, dt: number) => void;
}

/** Starts drawing and returns a stop function, or null when WebGL is not available. */
export function runShader(canvas: HTMLCanvasElement, frag: string, o: ShaderOptions): (() => void) | null {
  const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: "high-performance" });
  if (!gl) return null;
  const program = gl.createProgram()!;
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(program, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { gl.deleteProgram(program); return null; }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  const places = new Map<string, WebGLUniformLocation | null>();
  const at = (n: string) => { if (!places.has(n)) places.set(n, gl.getUniformLocation(program, n)); return places.get(n)!; };
  o.init?.(gl, at);

  const still = stillMotion();
  let raf = 0, last = 0, time = 0, scale = 1, slow = 0, seen = true;
  const draw = (now: number) => {
    raf = 0;
    const gap = last ? now - last : 16;
    last = now;
    const dt = Math.min(0.05, gap / 1000);
    time += dt;
    // Several slow frames in a row: draw fewer pixels.
    slow = gap > 30 && gap < 400 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 12 && scale > 0.45) { scale *= 0.75; slow = 0; size(); }
    o.frame(gl, at, time, dt);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!still && seen) raf = requestAnimationFrame(draw);
  };
  const wake = () => { if (!raf) { last = 0; raf = requestAnimationFrame(draw); } };
  const size = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const k = Math.min(Math.max(1.6, Math.min(2, devicePixelRatio || 1)), o.maxPx / Math.max(w, h)) * scale;
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(at("uRes"), canvas.width, canvas.height);
  };
  const ro = new ResizeObserver(() => { size(); wake(); });
  const io = new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen) wake(); });
  ro.observe(canvas);
  io.observe(canvas);
  return () => { cancelAnimationFrame(raf); raf = 0; seen = false; ro.disconnect(); io.disconnect(); gl.deleteBuffer(buffer); gl.deleteProgram(program); };
}
