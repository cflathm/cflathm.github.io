import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { DOMParser, type Element } from '@xmldom/xmldom';
import { strFromU8, unzipSync } from 'fflate';

// Read the course layouts at build time. Students get searchable HTML, and
// PowerPoint remains the only copy of each lecture that needs editing.
function elements(parent: Element, name: string) {
  return Array.from(parent.getElementsByTagName(name));
}

function text(shape: Element) {
  return elements(shape, 'a:p')
    .map((p) =>
      elements(p, 'a:t')
        .map((t) => t.textContent)
        .join(''),
    )
    .join(' ')
    .trim();
}

function readSlide(page: Element, file: string) {
  // PowerPoint preserves the layout indices even when it renames a text box.
  // 0 is the title, 1 is context, 2 is the discussion question. After those,
  // each term and its explanation occupy two consecutive placeholders.
  const fields = new Map<number, string>();
  for (const shape of elements(page, 'p:sp')) {
    const value = text(shape);
    if (!value) continue;
    const placeholder = elements(shape, 'p:ph')[0];
    const index = Number(placeholder?.getAttribute('idx') ?? 0);
    if (!placeholder || fields.has(index))
      throw new Error(`Check the text placeholders in ${file} near “${value}”`);
    fields.set(index, value);
  }
  const title = fields.get(0);
  if (!title) throw new Error(`Missing lecture slide title in ${file}`);
  const pairs: [string, string][] = [];
  for (let i = 3; i <= Math.max(...fields.keys()); i += 2) {
    const term = fields.get(i);
    const meaning = fields.get(i + 1);
    if (term && meaning) pairs.push([term, meaning]);
    else if (term || meaning)
      throw new Error(`Incomplete definition on “${title}” in ${file}`);
  }
  const table = elements(page, 'a:tr').map((row) =>
    elements(row, 'a:tc').map(text),
  );
  const columns = elements(page, 'a:gridCol').map((col) =>
    Number(col.getAttribute('w')),
  );
  const total = columns.reduce((sum, width) => sum + width, 0);
  const background = elements(page, 'p:bg')[0];
  return {
    title,
    lead: fields.get(1),
    prompt: fields.get(2),
    pairs: pairs.length ? pairs : undefined,
    table: table.length ? table : undefined,
    widths: total ? columns.map((width) => width / total) : undefined,
    dark:
      !!background &&
      elements(background, 'a:srgbClr')[0]
        ?.getAttribute('val')
        ?.toUpperCase() === '17213B',
  };
}

export async function readLecture(pptx: string) {
  const files = unzipSync(await readFile(`public${pptx}`), {
    filter: ({ name }) =>
      /^ppt\/(slides\/|media\/|_rels\/|presentation\.xml)/.test(name),
  });
  function xml(file: string) {
    if (!files[file]) throw new Error(`Missing ${file} in ${pptx}`);
    return new DOMParser().parseFromString(
      strFromU8(files[file]),
      'application/xml',
    ).documentElement!;
  }
  function relationships(file: string) {
    const folder = posix.dirname(file);
    const rels = xml(`${folder}/_rels/${posix.basename(file)}.rels`);
    return new Map(
      elements(rels, 'Relationship').map((rel) => [
        rel.getAttribute('Id'),
        posix.resolve('/', folder, rel.getAttribute('Target')!).slice(1),
      ]),
    );
  }
  // Use presentation order, which can differ from the filenames after a reorder.
  const main = 'ppt/presentation.xml';
  const refs = relationships(main);
  let artwork = '';
  const slides = elements(xml(main), 'p:sldId').map((id, i) => {
    const file = refs.get(id.getAttribute('r:id'))!;
    const page = xml(file);
    if (i === 0) {
      const image = elements(page, 'a:blip')[0]?.getAttribute('r:embed');
      const path = image && relationships(file).get(image);
      if (path && files[path]) {
        const type = path.endsWith('.png') ? 'png' : 'jpeg';
        artwork = `data:image/${type};base64,${Buffer.from(files[path]).toString('base64')}`;
      }
    }
    return readSlide(page, `${pptx} slide ${i + 1}`);
  });
  return { slides, artwork };
}
