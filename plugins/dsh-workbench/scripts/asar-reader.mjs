import fs from 'node:fs';

function loadHeader(archivePath) {
  const buffer = fs.readFileSync(archivePath);
  const pickleSize = buffer.readUInt32LE(4);
  const jsonSize = buffer.readUInt32LE(12);
  return { buffer, header: JSON.parse(buffer.toString('utf8', 16, 16 + jsonSize)), dataStart: 8 + pickleSize };
}

function findEntry(files, wanted, prefix = '') {
  for (const [name, entry] of Object.entries(files ?? {})) {
    const internal = prefix ? `${prefix}/${name}` : name;
    if (entry.files) {
      const nested = findEntry(entry.files, wanted, internal);
      if (nested) return nested;
    } else if (internal === wanted) return entry;
  }
  return null;
}

export function readAsarEntry(archivePath, wanted) {
  const { buffer, header, dataStart } = loadHeader(archivePath);
  const entry = findEntry(header.files, wanted);
  if (!entry || entry.unpacked) throw new Error(`ASAR entry unavailable: ${wanted}`);
  const start = dataStart + Number(entry.offset);
  return buffer.toString('utf8', start, start + Number(entry.size));
}

export function extractAsarPrefix(archivePath, prefix, destination, include) {
  const { buffer, header, dataStart } = loadHeader(archivePath);
  const entries = [];
  const walk = (files, current = '') => {
    for (const [name, entry] of Object.entries(files ?? {})) {
      const internal = current ? `${current}/${name}` : name;
      if (entry.files) walk(entry.files, internal);
      else if (internal.startsWith(prefix) && include(internal)) entries.push({ internal, entry });
    }
  };
  walk(header.files);
  for (const { internal, entry } of entries) {
    if (entry.unpacked) throw new Error(`Refusing to extract unpacked ASAR entry: ${internal}`);
    const start = dataStart + Number(entry.offset);
    const relative = internal.slice(prefix.length).replace(/^\//, '');
    const output = `${destination}/${relative}`;
    fs.mkdirSync(output.slice(0, output.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(output, buffer.subarray(start, start + Number(entry.size)));
  }
  return entries.length;
}
