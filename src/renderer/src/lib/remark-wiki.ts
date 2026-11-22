/** 把 Obsidian wiki 链接 `[[目标|别名]]` 转成内部链接节点，交给渲染层拦截点击 */

interface TextNode {
  type: 'text';
  value: string;
}

interface LinkNode {
  type: 'link';
  url: string;
  title?: string;
  children: TextNode[];
}

export function remarkWikiLinks() {
  return (tree: unknown) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    walk(tree as any);
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function walk(node: any): void {
  if (!node || !Array.isArray(node.children)) return;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index];
    if (child?.type === 'text' && typeof child.value === 'string' && child.value.includes('[[')) {
      const parts = splitWikiText(child.value);
      if (parts) {
        node.children.splice(index, 1, ...parts);
        index += parts.length - 1;
        continue;
      }
    }
    walk(child);
  }
}

function splitWikiText(value: string): Array<TextNode | LinkNode> | null {
  const regex = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
  const parts: Array<TextNode | LinkNode> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(value)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', value: value.slice(lastIndex, match.index) });
    }
    const target = match[1].trim();
    const label = (match[2] ?? match[1]).trim();
    parts.push({
      type: 'link',
      url: `wiki:${encodeURIComponent(target)}`,
      title: target,
      children: [{ type: 'text', value: label }],
    });
    lastIndex = match.index + match[0].length;
  }
  if (parts.length === 0) return null;
  if (lastIndex < value.length) parts.push({ type: 'text', value: value.slice(lastIndex) });
  return parts;
}

export function isWikiUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.startsWith('wiki:');
}

export function wikiTarget(url: string): string {
  return decodeURIComponent(url.slice('wiki:'.length));
}
