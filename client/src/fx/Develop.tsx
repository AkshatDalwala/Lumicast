// The frame while its image is being made: a beam of light crosses it, splits into colour at its edge, and the black
// background turns white behind it for a moment. It shows what is being done; it is not a progress measurement.
import { useEffect, useRef, useState } from "react";
import { runShader, stillMotion } from "./shader.ts";

const FRAG = `
precision highp float;
uniform vec2 uRes; uniform sampler2D uTex; uniform float uTime;
vec3 spec(float x){ return clamp(vec3(1.5-abs(4.*x-1.),1.5-abs(4.*x-2.),1.5-abs(4.*x-3.)),0.,1.); }
float lum(vec3 c){ return dot(c,vec3(.3,.59,.11)); }
void main(){
  vec2 uv=gl_FragCoord.xy/uRes;
  float k=mod(uTime,4.6)/4.6, beam=mix(-.25,1.55,k*k*(3.-2.*k));
  float x=uv.x-beam+(uv.y-.5)*.16;                   // the beam leans a little
  float near=exp(-abs(x)*13.);
  float s=.016*near;
  vec3 c=vec3(texture2D(uTex,uv+vec2(s,0.)).r,texture2D(uTex,uv).g,texture2D(uTex,uv-vec2(s,0.)).b);
  float m=0.;
  for(int i=0;i<8;i++){ float a=float(i)*.785; m+=lum(texture2D(uTex,uv+vec2(cos(a),sin(a))*.004).rgb); }
  float piece=smoothstep(.05,.3,max(m/8.,lum(c)));
  float dev=x<0.?exp(x*3.4):0.;                       // developed behind the beam, then it fades
  c=mix(c,mix(vec3(.95),c*1.08,piece),dev*.94);
  float band=smoothstep(0.,.012,x)*(1.-smoothstep(.02,.1,x));
  c+=spec(clamp(1.-x/.1,0.,1.))*band*.5;
  c+=vec3(1.)*exp(-abs(x)*170.)*.95+vec3(.9,.95,1.)*exp(-abs(x)*22.)*.12;
  gl_FragColor=vec4(c,1.);
}`;

export function Develop({ url, label }: { url: string; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!img || !canvas.current || stillMotion()) return;
    const stop = runShader(canvas.current, FRAG, {
      maxPx: 1300,
      init: (gl) => {
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        for (const [k, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      },
      frame: (gl, at, t) => gl.uniform1f(at("uTime"), t),
    });
    setOn(!!stop);
    return () => { stop?.(); };
  }, [img]);
  return (
    <div className="develop">
      <img src={url} alt={label} draggable={false} onLoad={(e) => setImg(e.currentTarget)} />
      <canvas ref={canvas} aria-hidden="true" hidden={!on && !!img && stillMotion()} />
      <i className="corner a" /><i className="corner b" /><i className="corner c" /><i className="corner d" />
    </div>
  );
}
