"use strict";

const vertexSource = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_startPos;
layout(location = 1) in vec2 a_targetPos;
layout(location = 2) in vec4 a_color;
layout(location = 3) in float a_seed;

uniform float u_progress;
uniform float u_swirl;
uniform vec2 u_resolution;
uniform float u_pixelScale;
uniform bool u_mapped;
uniform bool u_dots;
uniform bool u_scan;
uniform float u_scanWidth;
uniform float u_trailAge;
uniform float u_trailAlpha;
layout(location = 4) in float a_scanStage;
layout(location = 5) in float a_arcSide;
out vec4 v_color;
out float v_round;

float ease(float t) {
  return t * t * t * (10.0 + t * (-15.0 + 6.0 * t));
}

void main() {
  float t = u_scan
    ? clamp((u_progress - u_trailAge - a_scanStage) / u_scanWidth, 0.0, 1.0)
    : u_progress - u_trailAge;
  if (u_scan) t = ease(t);
  vec2 target = u_mapped ? a_targetPos : a_startPos;
  vec2 delta = (target - a_startPos) * u_resolution;
  float distancePixels = length(delta);
  if (u_trailAge > 0.0 && (t <= 0.0 || (!u_scan && distancePixels < 1.5))) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    gl_PointSize = 1.0;
    v_color = vec4(0.0);
    v_round = 0.0;
    return;
  }
  vec2 pos = mix(a_startPos, target, t);
  v_round = 0.0;
  gl_PointSize = u_pixelScale;
  if (u_scan && t > 0.0 && t < 1.0 && distancePixels > 0.001) {
    float envelope = sin(3.14159265 * t);
    vec2 normal = vec2(-delta.y, delta.x) / max(1.0, distancePixels);
    float arc = min(max(distancePixels * 0.23, min(u_resolution.x, u_resolution.y) * 0.008), min(u_resolution.x, u_resolution.y) * 0.08);
    pos += normal * arc * envelope * u_swirl * a_arcSide / u_resolution;
    v_round = envelope;
    gl_PointSize = max(1.0, u_pixelScale * (1.0 + envelope * 0.35));
  }
  if (!u_scan && t > 0.0 && t < 1.0 && distancePixels > 0.001) {
    float envelope = sin(3.14159265 * t);
    // Work in pixel units so a horizontal or vertical canvas bends isotropically.
    vec2 normal = vec2(-delta.y, delta.x) / max(1.0, distancePixels);
    float phase = a_seed * 6.2831853;
    float spin = sin(phase + 6.2831853 * t);
    vec2 scatter = vec2(sin(phase + 14.0 * t), cos(phase * 2.0 - 12.0 * t));
    vec2 offset = normal * spin * min(distancePixels * 0.37, min(u_resolution.x, u_resolution.y) * 0.21)
                + scatter * (2.0 + a_seed * 6.0) * min(distancePixels, 2.0) * 0.5;
    pos += offset * envelope * u_swirl / u_resolution;
    if (u_dots) {
      v_round = envelope;
      gl_PointSize = max(1.0, u_pixelScale * (1.0 - envelope * 0.43));
    }
  }
  gl_Position = vec4(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0, 0.0, 1.0);
  v_color = a_color;
  if (u_trailAge > 0.0) {
    v_round = 1.0;
    gl_PointSize = max(1.0, u_pixelScale * 1.7);
    v_color.rgb = mix(a_color.rgb, vec3(0.37, 0.82, 1.0), 0.58);
    v_color.a *= u_trailAlpha;
  }
}`;

const fragmentSource = `#version 300 es
precision highp float;
in vec4 v_color;
in float v_round;
out vec4 outColor;

void main() {
  float coverage = 1.0;
  if (v_round > 0.0) {
    vec2 point = abs(gl_PointCoord - 0.5);
    float circle = 1.0 - smoothstep(0.34, 0.55, length(point));
    coverage = mix(1.0, circle * 0.78, v_round);
  }
  float opacity = v_color.a * coverage;
  outColor = vec4(v_color.rgb * opacity, opacity);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const error = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(error);
  }
  return shader;
}

class PixelRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
    });
    if (!gl) throw new Error("此设备未启用 WebGL2。请使用已开启硬件加速的浏览器。");
    this.gl = gl;
    const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vertex);
    gl.attachShader(this.program, fragment);
    gl.linkProgram(this.program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.program));

    this.uniforms = Object.fromEntries(
      ["progress", "swirl", "resolution", "pixelScale", "mapped", "dots", "trailAge", "trailAlpha", "scan", "scanWidth"].map(name => [
        name, gl.getUniformLocation(this.program, `u_${name}`),
      ]),
    );
    this.vao = gl.createVertexArray();
    this.trailVao = gl.createVertexArray();
    this.blockVao = gl.createVertexArray();
    this.blockTrailVao = gl.createVertexArray();
    this.scanVao = gl.createVertexArray();
    this.starts = gl.createBuffer();
    this.targets = gl.createBuffer();
    this.colors = gl.createBuffer();
    this.blockStarts = gl.createBuffer();
    this.blockTargets = gl.createBuffer();
    this.scanTargets = gl.createBuffer();
    this.scanMeta = gl.createBuffer();
    this.count = 0;
    gl.disable(gl.DITHER);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  setImage({ width, height, start, colors }) {
    const gl = this.gl;
    this.width = width;
    this.height = height;
    this.count = width * height;
    this.mapped = false;
    this.blockConfigured = false;
    this.trailStride = this.count >= 250_000 ? 16 : this.count >= 50_000 ? 8 : this.count >= 1_000 ? 3 : 1;
    this.setScale(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.starts);
    gl.bufferData(gl.ARRAY_BUFFER, start, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.targets);
    gl.bufferData(gl.ARRAY_BUFFER, this.count * 8, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colors);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
    this.configure(this.vao, this.starts, this.targets, 12, 1);
    this.configure(this.trailVao, this.starts, this.targets, 12, this.trailStride);
    this.scanConfigured = false;
  }

  configure(vao, from, to, startStride, stride) {
    const gl = this.gl;
    gl.bindVertexArray(vao);
    const attributes = [
      [0, from, 2, gl.FLOAT, false, startStride, 0],
      [1, to, 2, gl.FLOAT, false, 8, 0],
      [2, this.colors, 4, gl.UNSIGNED_BYTE, true, 4, 0],
      [3, this.starts, 1, gl.FLOAT, false, 12, 8],
    ];
    for (const [location, buffer, size, type, normalized, byteStride, offset] of attributes) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, type, normalized, byteStride * stride, offset);
    }
    gl.bindVertexArray(null);
  }

  setBlockPhase(from, to) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blockStarts);
    gl.bufferData(gl.ARRAY_BUFFER, from, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blockTargets);
    gl.bufferData(gl.ARRAY_BUFFER, to, gl.DYNAMIC_DRAW);
    if (!this.blockConfigured) {
      this.configure(this.blockVao, this.blockStarts, this.blockTargets, 8, 1);
      this.configure(this.blockTrailVao, this.blockStarts, this.blockTargets, 8, this.trailStride);
      this.blockConfigured = true;
    }
  }

  setTargets(positions) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.targets);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
    this.mapped = true;
  }

  setScanPlan(positions, stages, pairs, motionWindow) {
    this.scanWidth = motionWindow;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.scanTargets);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
    const metadata = new Float32Array(stages.length * 2);
    for (let i = 0; i < stages.length; i++) {
      metadata[i * 2] = stages[i];
    }
    for (let i = 0; i < pairs.length; i += 2) {
      metadata[pairs[i] * 2 + 1] = 1;
      metadata[pairs[i + 1] * 2 + 1] = -1;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.scanMeta);
    gl.bufferData(gl.ARRAY_BUFFER, metadata, gl.STATIC_DRAW);
    this.configure(this.scanVao, this.starts, this.scanTargets, 12, 1);
    gl.bindVertexArray(this.scanVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.scanMeta);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 8, 0);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 1, gl.FLOAT, false, 8, 4);
    gl.bindVertexArray(null);
    this.scanConfigured = true;
    this.mapped = true;
  }

  setScale(scale) {
    this.scale = scale;
    const width = this.width * scale;
    const height = this.height * scale;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  draw(progress, swirl, dots, background = null, block = false, scan = false) {
    const gl = this.gl;
    if (!this.count || gl.isContextLost()) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (background) gl.clearColor(background[0], background[1], background[2], 1);
    else gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const moving = progress > 0 && progress < 1;
    if (background || moving) gl.enable(gl.BLEND);
    else gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.bindVertexArray(scan ? this.scanVao : block ? this.blockVao : this.vao);
    gl.uniform1f(this.uniforms.progress, progress);
    gl.uniform1f(this.uniforms.swirl, swirl);
    gl.uniform2f(this.uniforms.resolution, this.width, this.height);
    gl.uniform1f(this.uniforms.pixelScale, this.scale);
    gl.uniform1i(this.uniforms.mapped, this.mapped || block);
    gl.uniform1i(this.uniforms.dots, dots);
    gl.uniform1i(this.uniforms.scan, scan);
    gl.uniform1f(this.uniforms.scanWidth, this.scanWidth ?? 1);
    gl.uniform1f(this.uniforms.trailAge, 0);
    gl.drawArrays(gl.POINTS, 0, this.count);
    if (scan) {
      gl.disable(gl.BLEND);
      return;
    }
    if (moving && (this.mapped || block)) {
      gl.bindVertexArray(block ? this.blockTrailVao : this.trailVao);
      const samples = Math.ceil(this.count / this.trailStride);
      const interval = block ? 0.047 : 0.022;
      const fade = Math.min(1, (1 - progress) * 7);
      for (let sample = 5; sample >= 1; sample--) {
        gl.uniform1f(this.uniforms.trailAge, interval * sample);
        gl.uniform1f(this.uniforms.trailAlpha, (0.78 - sample * 0.15) * fade);
        gl.drawArrays(gl.POINTS, 0, samples);
      }
    }
  }
}

class BlockTimeline {
  constructor(width, height, swaps, offsets) {
    this.width = width;
    this.swaps = swaps;
    this.offsets = offsets;
    this.x = Float32Array.from({ length: width }, (_, i) => (i + 0.5) / width);
    this.y = Float32Array.from({ length: height }, (_, i) => (i + 0.5) / height);
    this.owners = new Uint32Array(width * height);
    this.coords = new Float32Array(width * height * 2);
    this.before = new Float32Array(this.coords.length);
    this.applied = 0;
    this.step = -1;
    for (let i = 0; i < this.owners.length; i++) {
      this.owners[i] = i;
      this.setPosition(i, i);
    }
  }

  setPosition(pixel, cell) {
    this.coords[pixel * 2] = this.x[cell % this.width];
    this.coords[pixel * 2 + 1] = this.y[Math.floor(cell / this.width)];
  }

  swap(offset) {
    const a = this.swaps[offset];
    const b = this.swaps[offset + 1];
    const first = this.owners[a];
    const second = this.owners[b];
    this.owners[a] = second;
    this.owners[b] = first;
    this.setPosition(first, b);
    this.setPosition(second, a);
  }

  seek(offset) {
    while (this.applied > offset) {
      this.applied -= 2;
      this.swap(this.applied);
    }
    while (this.applied < offset) {
      this.swap(this.applied);
      this.applied += 2;
    }
  }

  stage(step, renderer) {
    if (step === this.step) return;
    this.seek(this.offsets[step]);
    this.before.set(this.coords);
    this.seek(this.offsets[step + 1]);
    renderer.setBlockPhase(this.before, this.coords);
    this.step = step;
  }
}
