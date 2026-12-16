// The cut: every scene's frames through its camera, the scenes end to end, the captions over them, the narration under
// them — one ffmpeg run, H.264 1920x1080 at FPS.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FPS } from './stage.mjs';

export const OUT = { width: 1920, height: 1080 };
const BG = '0x0f1115';      // what a scene fades from and to: the control room's background
const n = (v) => +v.toFixed(5);

/** One camera property over scene time `it`: it holds, and moves between keys along a smoothstep. */
function track(keys, prop) {
  let from = prop === 'z' ? 1 : 0.5, expr = String(from);    // a scene opens on the whole page
  for (const k of keys) {
    const p = `((it-${n(k.t)})/${n(k.dur)})`;
    expr = `if(lt(it,${n(k.t)}),${expr},if(lt(it,${n(k.t + k.dur)}),${n(from)}+${n(k[prop] - from)}*${p}*${p}*(3-2*${p}),${n(k[prop])}))`;
    from = k[prop];
  }
  return expr;
}

/** The camera's keys in order, each move cut short where the next one begins. */
function moves(camera, dur) {
  const keys = camera.filter((k) => k.t < dur).sort((a, b) => a.t - b.t).map((k) => ({ ...k }));
  keys.forEach((k, i) => { k.dur = Math.max(0.05, Math.min(k.dur, (keys[i + 1]?.t ?? dur) - k.t)); });
  return keys;
}

/** A concat-demuxer list of stills, each shown for its number of 1/FPS ticks. */
async function list(file, entries) {
  const q = (p) => `file '${p.replace(/'/g, "'\\''")}'`;
  const lines = entries.flatMap(([p, ticks]) => [q(p), `duration ${n(ticks / FPS)}`]);
  await fs.writeFile(file, ['ffconcat version 1.0', ...lines, q(entries.at(-1)[0]), ''].join('\n'));   // the last entry twice: its duration counts only then
  return file;
}

/**
 * scenes: [{ id, dir, frames: [[file, ticks]], dur, camera, fade? }]   (fade: seconds from / to the background)
 * captions: [[png, ticks]] over the whole timeline; audio: the narration WAV; out: the mp4.
 * preview: quarter size and a fast encode, for looking at a cut.
 */
export async function compose({ scenes, captions, audio, out, work, preview = false }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const graph = [];
  for (const [i, s] of scenes.entries()) {
    args.push('-f', 'concat', '-safe', '0', '-i', await list(path.join(work, `${s.id}.txt`), s.frames.map(([f, t]) => [path.join(s.dir, f), t])));
    const keys = moves(s.camera, s.dur);
    const view = keys.length
      ? `format=gbrp,zoompan=z='${track(keys, 'z')}':x='(${track(keys, 'cx')})*iw-iw/zoom/2':y='(${track(keys, 'cy')})*ih-ih/zoom/2':d=1:s=${OUT.width}x${OUT.height}:fps=${FPS}`
      : `scale=${OUT.width}:${OUT.height}:flags=lanczos,format=gbrp`;
    const fade = s.fade ? `,fade=t=in:st=0:d=${s.fade}:color=${BG},fade=t=out:st=${n(s.dur - s.fade)}:d=${s.fade}:color=${BG}` : '';
    graph.push(`[${i}:v]fps=${FPS},trim=duration=${n(s.dur)},setpts=PTS-STARTPTS,${view},setsar=1${fade}[s${i}]`);
  }
  const N = scenes.length;
  args.push('-f', 'concat', '-safe', '0', '-i', await list(path.join(work, 'captions.txt'), captions), '-i', audio);
  graph.push(
    `${scenes.map((_, i) => `[s${i}]`).join('')}concat=n=${N}:v=1:a=0[cut]`,
    `[${N}:v]fps=${FPS},format=gbrap[cap]`,
    `[cut][cap]overlay=format=gbrp:eof_action=pass[pic]`,
    // players read HD as BT.709, limited range: say so and convert to it
    `[pic]${preview ? 'scale=960:540:flags=bicubic,' : ''}scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]`,
    `[${N + 1}:a]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]`,
  );
  args.push('-filter_complex', graph.join(';'), '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', preview ? 'veryfast' : 'slow', '-crf', preview ? '30' : '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-r', String(FPS), '-g', String(FPS * 2), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-t', String(n(scenes.reduce((t, s) => t + s.dur, 0))), '-movflags', '+faststart', out);
  await new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    ff.on('error', reject);
    ff.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`))));
  });
}
