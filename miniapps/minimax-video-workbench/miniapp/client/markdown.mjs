const escapeHtml = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

function inline(text) {
  const tokens = /\\([\\\x60*_|[\]])|`([^\x60]+)`|\*\*([^*]+)\*\*|<br\s*\/?>/gi;
  let html = '';
  let offset = 0;
  for (const token of text.matchAll(tokens)) {
    html += escapeHtml(text.slice(offset, token.index));
    const [match, escaped, code, bold] = token;
    if (escaped !== undefined) html += escapeHtml(escaped);
    else if (code !== undefined) html += '<code>' + escapeHtml(code) + '</code>';
    else if (bold !== undefined) html += '<strong>' + inline(bold) + '</strong>';
    else html += '<br>';
    offset = token.index + match.length;
  }
  return html + escapeHtml(text.slice(offset));
}

const listItem = /^\s*(?:([-+*])|(\d+)\.)\s+(.+)$/;
const cells = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(value => value.trim());
const isRow = line => /^\s*\|/.test(line ?? '');
const isSeparator = line => isRow(line) && cells(line).every(cell => /^:?-{3,}:?$/.test(cell));

export function renderMarkdown(source) {
  const lines = source.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const html = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
    } else if (line.startsWith('> ')) {
      html.push('<blockquote>' + inline(line.slice(2)) + '</blockquote>');
    } else if (line.startsWith('\x60\x60\x60')) {
      const block = [];
      while (index < lines.length && !lines[index].startsWith('\x60\x60\x60')) block.push(lines[index++]);
      if (index < lines.length) index++;
      html.push('<pre><code>' + escapeHtml(block.join('\n')) + '</code></pre>');
    } else if (isRow(line) && isSeparator(lines[index])) {
      const headers = cells(line);
      index++;
      html.push('<table><thead><tr>' + headers.map(cell => '<th scope="col">' + inline(cell) + '</th>').join('') + '</tr></thead><tbody>');
      while (isRow(lines[index])) {
        const row = cells(lines[index++]);
        html.push('<tr>' + headers.map((_, column) => '<td>' + inline(row[column] ?? '') + '</td>').join('') + '</tr>');
      }
      html.push('</tbody></table>');
    } else if (listItem.test(line)) {
      let item = listItem.exec(line);
      const ordered = Boolean(item[2]);
      const tag = ordered ? 'ol' : 'ul';
      html.push('<' + tag + '>');
      do {
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
        const content = task ? (task[1] === ' ' ? '☐ ' : '☑ ') + inline(task[2]) : inline(item[3]);
        html.push('<li>' + content + '</li>');
        item = listItem.exec(lines[index] ?? '');
        if (!item || Boolean(item[2]) !== ordered) break;
        index++;
      } while (true);
      html.push('</' + tag + '>');
    } else {
      html.push('<p>' + inline(line) + '</p>');
    }
  }
  return html.join('\n');
}
