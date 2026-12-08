import fs from 'node:fs';

const MIN_PAUSE = 0.8;
const KEEP_BOUNDARY = 0.15;
const MAX_CUTS = 20;

export function planSilenceCuts(stderr, duration) {
  if (!Number.isFinite(duration) || duration <= 0 || typeof stderr !== 'string') return null;
  const removals = [];
  let start = null;
  for (const line of stderr.split(/\r?\n/)) {
    const match = /\[(?:Parsed_)?silencedetect[^\]]*\]\s+silence_(start|end):\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (!match) continue;
    const time = Math.min(duration, Math.max(0, Number(match[2])));
    if (match[1] === 'start') {
      if (start !== null) return null;
      start = time;
      continue;
    }
    if (start === null || time < start || start < (removals.at(-1)?.[1] ?? 0)) return null;
    if (time - start >= MIN_PAUSE) removals.push([start + KEEP_BOUNDARY, time - KEEP_BOUNDARY]);
    start = null;
  }
  if (start !== null && duration - start >= MIN_PAUSE) {
    removals.push([start + KEEP_BOUNDARY, duration - KEEP_BOUNDARY]);
  }
  // Leave an entirely quiet clip intact, and bound the complexity of the filter graph.
  if (!removals.length || (removals.length === 1 && removals[0][0] <= KEEP_BOUNDARY + 0.05
    && removals[0][1] >= duration - KEEP_BOUNDARY - 0.05)) return [];
  if (removals.length > MAX_CUTS) return null;
  let from = 0;
  const ranges = [];
  for (const [first, last] of removals) {
    if (first > from) ranges.push([from, first]);
    from = last;
  }
  if (duration > from) ranges.push([from, duration]);
  return ranges;
}

export function silenceCutFilter(ranges, layoutFilter) {
  const split = (prefix) => ranges.map((_, index) => `[${prefix}${index}]`).join('');
  const commands = [
    `[0:v:0]setpts=PTS-STARTPTS,split=${ranges.length}${split('v')}`,
    `[0:a:0]asetpts=PTS-STARTPTS,apad=whole_dur=${ranges.at(-1)[1].toFixed(4)},asplit=${ranges.length}${split('a')}`,
  ];
  for (const [index, [start, end]] of ranges.entries()) {
    const limits = `start=${start.toFixed(4)}:end=${end.toFixed(4)}`;
    commands.push(`[v${index}]trim=${limits},setpts=PTS-STARTPTS[vc${index}]`,
      `[a${index}]atrim=${limits},asetpts=PTS-STARTPTS[ac${index}]`);
  }
  const sequence = ranges.map((_, index) => `[vc${index}][ac${index}]`).join('');
  commands.push(`${sequence}concat=n=${ranges.length}:v=1:a=1[trimmed][audio]`,
    `[trimmed]${layoutFilter}[video]`);
  return commands.join(';');
}

export function validCaptionFile(file, maxDuration) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size <= 0 || info.size > 120_000) return false;
  const contents = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  const cues = contents.split(/\r?\n\s*\r?\n/);
  if (!cues.length || cues.length > 250) return false;
  const seconds = (stamp) => {
    const [hours, minutes, rest] = stamp.split(':');
    return Number(hours) * 3600 + Number(minutes) * 60 + Number(rest.replace(',', '.'));
  };
  let previous = 0;
  for (const cue of cues) {
    const lines = cue.split(/\r?\n/);
    const times = /^(\d\d:[0-5]\d:[0-5]\d,\d{3}) --> (\d\d:[0-5]\d:[0-5]\d,\d{3})$/.exec(lines[1] ?? '');
    if (!/^\d+$/.test(lines[0]) || !times || !lines.slice(2).join('').trim()) return false;
    const [from, to] = times.slice(1).map(seconds);
    if (from < previous || to <= from || to > maxDuration + 0.5) return false;
    previous = from;
  }
  return true;
}
