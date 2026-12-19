const vertex = `
attribute vec2 position;
varying mediump vec2 screen;
void main() {
  screen = position;
  gl_Position = vec4(position, 0., 1.);
}`;

const fragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D panorama;
uniform vec4 view;
varying mediump vec2 screen;
void main() {
  vec3 ray = normalize(vec3(screen.x * view.w * view.z, screen.y * view.z, 1.));
  float c = cos(view.y), s = sin(view.y);
  vec3 dir = vec3(ray.x, c * ray.y + s * ray.z, c * ray.z - s * ray.y);
  float u = fract(0.5 + (atan(dir.x, dir.z) + view.x) / 6.28318530718);
  float v = 0.5 - asin(clamp(dir.y, -1., 1.)) / 3.14159265359;
  gl_FragColor = texture2D(panorama, vec2(u, v));
}`;

function createViewer(canvas, image, gl) {
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  const texture = gl.createTexture();
  function destroy() {
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(null);
    gl.deleteTexture(texture);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  }
  function compile(type, code) {
    const shader = gl.createShader(type);
    try {
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error('Shader unavailable');
      gl.attachShader(program, shader);
    } finally { gl.deleteShader(shader); }
  }
  try {
    compile(gl.VERTEX_SHADER, vertex);
    compile(gl.FRAGMENT_SHADER, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('Link failed');
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.uniform1i(gl.getUniformLocation(program, 'panorama'), 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    const location = gl.getUniformLocation(program, 'view');
    gl.viewport(0, 0, canvas.width, canvas.height);
    function draw({ yaw, pitch, fov }) {
      gl.uniform4f(location, yaw, pitch, Math.tan(fov / 2), canvas.width / canvas.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (gl.getError() !== gl.NO_ERROR) throw Error('Panorama draw failed');
    }
    return { draw, destroy };
  } catch (error) {
    destroy();
    throw error;
  }
}

function gesture(touches) {
  const points = Array.from(touches).slice(0, 2).map(touch => ({
    x: touch.clientX === undefined ? touch.x : touch.clientX,
    y: touch.clientY === undefined ? touch.y : touch.clientY,
  }));
  if (!points.length || points.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return null;
  const [first, second] = points;
  if (second) return { span: Math.hypot(first.x - second.x, first.y - second.y) };
  return first;
}

function move(camera, from, to, height) {
  if (!from || !to) return;
  if (from.span && to.span) {
    camera.fov = Math.max(0.45, Math.min(1.95, camera.fov * from.span / to.span));
  } else if (from.x !== undefined && to.x !== undefined) {
    const scale = camera.fov / height;
    camera.yaw += (from.x - to.x) * scale;
    camera.pitch = Math.max(-1.55, Math.min(1.55, camera.pitch + (to.y - from.y) * scale));
  }
}

module.exports = { createViewer, gesture, move };
