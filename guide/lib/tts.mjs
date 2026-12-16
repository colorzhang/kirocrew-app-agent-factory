// Narration: one WAV per cue (48 kHz mono, the engine's padding trimmed), cached by what is said and by whom, so a
// rebuild keeps its timings: a generative voice does not read the same line twice at the same length.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const RATE = 48000;

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const words = (lexicon) => Object.entries(lexicon).map(([word, as]) => [new RegExp(`\\b${word}\\b`, 'g'), word, as]);
const ipa = (as) => /^\/.+\/$/.test(as) && as.slice(1, -1);

/** A line as each engine is given it. The voice's `lexicon` maps a written word to how it is said: another spelling
 *  ("Keero"), or its sounds between slashes ("/ˈdɛmoʊ/", IPA) — which only Polly takes; `say` reads those words as
 *  written. Its `rate` is how fast it reads, in the engine's own terms: Polly's "106%", `say`'s words a minute. */
const SAID = {
  polly: (text, { lexicon, rate }) => {
    const said = words(lexicon).reduce((out, [re, word, as]) => out.replace(re,
      ipa(as) ? `<phoneme alphabet="ipa" ph="${ipa(as)}">${word}</phoneme>` : `<sub alias="${as}">${word}</sub>`), xml(text));
    return `<speak>${rate ? `<prosody rate="${rate}">${said}</prosody>` : said}</speak>`;
  },
  say: (text, { lexicon }) => words(lexicon).reduce((out, [re, , as]) => (ipa(as) ? out : out.replace(re, as)), text),
};

const ENGINES = {
  polly: { ext: 'mp3', speak: (said, voice, out) => run('aws', ['polly', 'synthesize-speech', '--engine', voice.engine, '--voice-id', voice.id,
    '--output-format', 'mp3', '--sample-rate', '24000', '--text-type', 'ssml', '--text', said, '--region', voice.region, out]) },
  say: { ext: 'aiff', speak: (said, voice, out) => run('say', ['-v', voice.id, '-r', String(voice.rate), '-o', out, said]) },
};

/** The samples of a 16-bit mono WAV file. */
export async function readWav(file) {
  const b = await fs.readFile(file);
  for (let p = 12; p + 8 <= b.length;) {
    const size = b.readUInt32LE(p + 4);
    if (b.toString('ascii', p, p + 4) === 'data') {
      const n = Math.min(size, b.length - p - 8) >> 1;
      const pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) pcm[i] = b.readInt16LE(p + 8 + 2 * i);
      return pcm;
    }
    p += 8 + size + (size & 1);
  }
  throw new Error(`${file}: no data chunk`);
}

export async function writeWav(file, pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length * 2, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length * 2, 40);
  await fs.writeFile(file, Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length * 2)]));
}

/** One line read aloud: its samples, from `dir` when this voice has read this line before. */
export async function speak(text, voice, dir) {
  const engine = ENGINES[voice.provider];
  if (!engine) throw new Error(`unknown voice provider ${voice.provider}`);
  const { lexicon, ...who } = voice, said = SAID[voice.provider](text, voice);
  const key = createHash('sha1').update(JSON.stringify([who, said])).digest('hex').slice(0, 16);
  const wav = path.join(dir, `${key}.wav`);
  if (!(await fs.stat(wav).catch(() => null))) {
    const raw = path.join(dir, `${key}.${engine.ext}`);
    await engine.speak(said, voice, raw);
    // the pauses belong to the timeline: cut the silence the engine puts around a clip
    const cut = 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.03';
    await run('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-af', `${cut},areverse,${cut},areverse`,
      '-ar', String(RATE), '-ac', '1', '-c:a', 'pcm_s16le', wav]);
    await fs.rm(raw);
  }
  return readWav(wav);
}
