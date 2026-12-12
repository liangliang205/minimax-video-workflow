const chapterKeys = {
  项目概览: 'summary',
  视觉与音频总纲: 'visual',
  实体锚点一览: 'anchors',
  分镜脚本: 'shots',
  后期音画: 'post',
  修改意见: 'notes',
};

// The director document is editable. Fenced examples and comments cannot start a chapter.
function headings(source) {
  const visible = source.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\r\n]/g, ' '));
  const result = [];
  let fence = null;
  let offset = 0;
  for (const line of visible.split('\n')) {
    const marker = /^[ \t]{0,3}(\x60{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (!fence) {
      const heading = /^(#{2,4})[ \t]+(.+?)\s*$/.exec(line);
      if (heading) result.push({ level: heading[1].length, title: heading[2], offset });
    }
    offset += line.length + 1;
  }
  return result;
}

function sections(source, level) {
  const matches = headings(source).filter(heading => heading.level === level);
  return matches.map((heading, index) => ({
    title: heading.title,
    offset: heading.offset,
    text: source.slice(heading.offset, matches[index + 1]?.offset).trim(),
  }));
}

function parseShot(section) {
  const match = /^镜\s+(\d+)\s*·\s*([^\s·]+)(?:\s*·\s*(.*))?$/.exec(section.title);
  if (!match) return null;
  const parts = sections(section.text, 4);
  const review = parts.filter(part => ['镜内节拍', '验收清单'].includes(part.title));
  const duration = /^\*\*头部标签\*\*：.*? · 时长：(\d+(?:\.\d+)?)s(?: ·|$)/m.exec(section.text)?.[1];
  return {
    id: match[2], label: [match[1] + ' · ' + (match[3] || match[2]), duration ? duration + ' 秒' : ''].filter(Boolean).join(' · '),
    review: review.length ? review.map(part => part.text).join('\n\n') : section.text,
    details: review.length ? [
      section.text.slice(section.text.indexOf('\n') + 1, parts[0].offset).trim(),
      ...parts.filter(part => !review.includes(part)).map(part => part.text),
    ].filter(Boolean).join('\n\n') : '',
  };
}

export function splitDirectorScript(source) {
  const chapters = {};
  for (const section of sections(source, 2)) {
    const key = chapterKeys[section.title.replace(/^[一二三四五六七八九十]+、\s*/, '')];
    if (key && !chapters[key]) chapters[key] = section.text;
  }
  const shots = sections(chapters.shots ?? '', 3).map(parseShot).filter(Boolean);
  return { chapters, shots, full: source };
}

export function reviewSectionForStage(stage, blocker, document) {
  if (blocker === 'HUMAN_DOC_EDIT_DETECTED' && document.chapters.notes) return 'notes';
  if (/^(references|images)/.test(stage ?? '')) return 'visual';
  if (/^(vsr|interpolate|tts|bgm|asr|master|upscale|release)/.test(stage ?? '')) return 'post';
  if (document.shots.length && stage && !stage.startsWith('script')) return 'shots';
  return 'summary';
}
