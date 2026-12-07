// A round brilliant, ray traced in real time: the real facet angles of a 57-facet cut, light refracted in, bounced
// inside and split into colour on the way out. It turns slowly and leans towards the pointer.
import { useEffect, useRef, useState } from "react";
import { Logo } from "../components/Logo.tsx";
import { runShader } from "./shader.ts";

const COUNT = 73;

/** The cut as planes (normal, distance), y up, girdle radius 1. */
function facets(): Float32Array {
  const out: number[] = [], rad = Math.PI / 180, girdle = 0.02, table = 0.56;
  const crown = girdle + (1 - table) * Math.tan(34.5 * rad);
  const ring = (n: number, from: number, tilt: number, r: number, y: number, up: 1 | -1) => {
    for (let k = 0; k < n; k++) {
      const a = (from + (k * 360) / n) * rad, s = Math.sin(tilt * rad), c = Math.cos(tilt * rad) * up;
      out.push(s * Math.cos(a), c, s * Math.sin(a), s * r + c * y);
    }
  };
  out.push(0, 1, 0, crown);                                             // table
  ring(8, 0, 34.5, 1, girdle, 1);                                       // crown mains
  ring(8, 22.5, 21, table * Math.cos(22.5 * rad), crown, 1);            // stars
  ring(16, 11.25, 40.5, 0.99, girdle, 1);                               // upper girdle
  ring(8, 0, 40.75, 1, -girdle, -1);                                    // pavilion mains
  ring(16, 11.25, 42.1, 0.992, -girdle, -1);                            // lower girdle
  ring(16, 11.25, 90, 0.985, 0, 1);                                     // girdle
  return new Float32Array(out);
}

const FRAG = `
precision highp float;
uniform vec2 uRes; uniform vec4 uP[${COUNT}]; uniform mat3 uR; uniform float uEnergy; uniform vec3 uDeep, uMid;
const int N=${COUNT};

float lamp(vec3 d, vec3 l, float k){ return pow(max(dot(d,normalize(l)),0.), k); }
// A dark studio: a ring of soft boxes overhead, two keys, a low rim light.
float env(vec3 d){
  float a=atan(d.z,d.x);
  float ring=smoothstep(.22,.4,d.y)*(1.-smoothstep(.8,.92,d.y))*smoothstep(.05,.3,sin(a*4.+.5));
  float s=.035+.1*smoothstep(-.3,1.,d.y)+.95*ring;
  s+=7.*lamp(d,vec3(.5,.8,.6),90.)+6.*lamp(d,vec3(-.7,.55,.4),120.)+5.*lamp(d,vec3(.1,.95,-.4),70.);
  s+=3.*lamp(d,vec3(-.2,.25,.95),160.)+1.2*lamp(d,vec3(.9,.05,-.3),24.);
  return s*(1.+uEnergy*.8);
}
float fres(float c){ float r=.172; return r+(1.-r)*pow(1.-c,5.); }

void main(){
  vec2 uv=(gl_FragCoord.xy*2.-uRes)/min(uRes.x,uRes.y);
  vec3 ro=vec3(0.,2.55,4.6), f=normalize(vec3(0.,-.16,0.)-ro), r=normalize(cross(f,vec3(0.,1.,0.))), u=cross(r,f);
  vec3 rd=normalize(uv.x*r+uv.y*u+4.5*f);
  vec3 o=ro*uR, d=rd*uR;                       // into the stone's own space (vector * matrix = transpose)
  float tn=-1e5, tf=1e5; vec3 n=vec3(0.,1.,0.);
  for(int i=0;i<N;i++){
    float den=dot(uP[i].xyz,d), t=(uP[i].w-dot(uP[i].xyz,o))/den;
    if(den<0.){ if(t>tn){ tn=t; n=uP[i].xyz; } } else if(t<tf) tf=t;
  }
  if(tn>tf){ gl_FragColor=vec4(0.); return; }
  float edge=smoothstep(0.,.03,tf-tn);
  vec3 p=o+d*tn; float F=fres(-dot(n,d));
  vec3 col=vec3(env(uR*reflect(d,n))*F);
  d=refract(d,n,1./2.42);
  float thr=1.-F;
  for(int b=0;b<7;b++){
    float t=1e5; vec3 m=n;
    for(int i=0;i<N;i++){
      float den=dot(uP[i].xyz,d);
      if(den>1e-4){ float q=(uP[i].w-dot(uP[i].xyz,p))/den; if(q<t){ t=q; m=uP[i].xyz; } }
    }
    p+=d*max(t,0.); 
    vec3 g=refract(d,-m,2.42);
    if(dot(g,g)>.01){
      float T=1.-fres(dot(g,m));
      vec3 cr=refract(d,-m,2.36), cb=refract(d,-m,2.485);
      vec3 e=vec3(env(uR*(dot(cr,cr)>.01?cr:g)), env(uR*g), dot(cb,cb)>.01?env(uR*cb):0.);
      col+=thr*T*e; thr*=1.-T;
    }
    if(thr<.03) break;
    d=reflect(d,m); p-=m*1e-4;
  }
  float l=dot(col,vec3(.3,.59,.11));
  col=max(mix(vec3(l),col,1.35),0.);           // a little more fire than nature
  col=1.-exp(-col*1.35);
  col=pow(col,vec3(.88));
  // The stone holds the colours of its stage (--gem-deep, --gem-mid) instead of grey and black; the fire stays.
  l=dot(col,vec3(.3,.59,.11));
  vec3 ice=mix(mix(uDeep,uMid,smoothstep(0.,.45,l)),vec3(1.),smoothstep(.4,.85,l));
  col=clamp(ice+(col-l)*1.1,0.,1.);
  gl_FragColor=vec4(col*edge,edge);
}`;

export function Gem({ energy = 0, className = "" }: { /** 0 at rest, 1 while something is happening. */ energy?: number; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const want = useRef(energy);
  want.current = energy;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let spin = 0.35, e = want.current, tx = 0, ty = 0, px = 0, py = 0;
    const move = (ev: PointerEvent) => {
      const b = el.getBoundingClientRect();
      px = Math.max(-1, Math.min(1, (ev.clientX - b.left - b.width / 2) / innerWidth * 2));
      py = Math.max(-1, Math.min(1, (ev.clientY - b.top - b.height / 2) / innerHeight * 2));
    };
    window.addEventListener("pointermove", move, { passive: true });
    const stop = runShader(el, FRAG, {
      maxPx: 960,
      init: (gl, at) => {
        gl.uniform4fv(at("uP"), facets());
        const css = getComputedStyle(el), rgb = (name: string) => css.getPropertyValue(name).trim().split(/\s+/).map((v) => Number(v) / 255);
        gl.uniform3fv(at("uDeep"), rgb("--gem-deep"));
        gl.uniform3fv(at("uMid"), rgb("--gem-mid"));
      },
      frame: (gl, at, t, dt) => {
        e += (want.current - e) * Math.min(1, dt * 3);
        spin += dt * (0.16 + e * 1.5);
        tx += (py * 0.35 - tx) * Math.min(1, dt * 4);
        ty += (px * 0.35 - ty) * Math.min(1, dt * 4);
        // R = lean (x, then z) * spin (y), column-major.
        const a = 0.1 + tx + Math.sin(t * 0.5) * 0.04, b = -0.08 - ty, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), c = Math.cos(spin), s = Math.sin(spin);
        const m = [cb, sb * ca, sb * sa, -sb, cb * ca, cb * sa, 0, -sa, ca]; // Rx * Rz
        const col = (x: number, y: number, z: number) => [m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z];
        gl.uniformMatrix3fv(at("uR"), false, [...col(c, 0, -s), ...col(0, 1, 0), ...col(s, 0, c)]);
        gl.uniform1f(at("uEnergy"), e);
      },
    });
    if (!stop) setFailed(true);
    return () => { window.removeEventListener("pointermove", move); stop?.(); };
  }, []);
  return <div className={`gem ${className}`} aria-hidden="true">{failed ? <Logo size={180} /> : <canvas ref={canvas} />}</div>;
}
