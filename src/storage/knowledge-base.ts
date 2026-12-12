import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { identifier } from '../schemas/script.js';
import { appendJsonl, atomicWrite, isInsideProject, readJsonl } from './fs-store.js';

const LESSONS_JSONL = 'kb/lessons.jsonl';
const LESSONS_MD = 'kb/lessons.md';

export const shotFeedbackSchema = z
  .object({
    category: z.enum(['creative', 'rendering', 'technical']).optional(),
    text: z.string().trim().min(1),
    /** Free-form labels, e.g. ['multi_subject_consistency']. */
    tags: z.array(z.string().trim().min(1)).default([]),
  })
  .passthrough();
export type ShotFeedback = z.infer<typeof shotFeedbackSchema>;

export const lessonSchema = z
  .object({
    id: z.string().uuid(),
    shotId: identifier,
    feedback: shotFeedbackSchema,
    createdAt: z.string().min(1),
  })
  .strict();
export type Lesson = z.infer<typeof lessonSchema>;

export interface FindLessonsQuery {
  shotId?: string;
  text?: string;
  tags?: string[];
  limit?: number;
}

/** Append a lesson for a shot (JSONL source of truth + regenerated Markdown view). */
export function appendLesson(root: string, input: { shotId: string; feedback: z.input<typeof shotFeedbackSchema>; id?: string; createdAt?: string }): Lesson {
  const lesson = lessonSchema.parse({
    id: input.id ?? randomUUID(),
    shotId: input.shotId,
    feedback: input.feedback,
    createdAt: input.createdAt ?? new Date().toISOString(),
  });
  const jsonl = isInsideProject(root, LESSONS_JSONL);
  const existing = readJsonl(jsonl);
  if (!existing.some(entry => (entry as Lesson).id === lesson.id)) appendJsonl(jsonl, lesson);
  const lessons = [...existing.filter(entry => (entry as Lesson).id !== lesson.id), lesson] as Lesson[];
  atomicWrite(isInsideProject(root, LESSONS_MD), renderLessons(lessons));
  return lesson;
}

function renderLessons(lessons: Lesson[]): string {
  const escape = (value: string) => value.replace(/\r?\n/gu, ' ').replace(/\|/gu, '\\|');
  const lines = ['# 项目经验知识库（kb/lessons.md）', '', '> 由 `kb/lessons.jsonl` 自动生成，请勿手工编辑。', ''];
  if (!lessons.length) lines.push('（暂无经验记录）', '');
  for (const lesson of [...lessons].reverse()) {
    lines.push(`## ${lesson.shotId} · ${lesson.createdAt}`, '', `- 分类：${lesson.feedback.category ?? 'unspecified'}`);
    if (lesson.feedback.tags.length) lines.push(`- 标签：${lesson.feedback.tags.map(escape).join(', ')}`);
    lines.push(`- 反馈：${escape(lesson.feedback.text)}`, '');
  }
  return lines.join('\n');
}

/** Case-insensitive lesson lookup by shot, free text and tags, newest first. */
export function findLessons(root: string, query: FindLessonsQuery): Lesson[] {
  const lessons = readJsonl(isInsideProject(root, LESSONS_JSONL)).map(entry => lessonSchema.parse(entry));
  const needle = query.text?.trim().toLowerCase();
  const tags = new Set((query.tags ?? []).map(tag => tag.toLowerCase()));
  const escaped = needle === undefined ? undefined : new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu');
  return lessons
    .filter(lesson =>
      (query.shotId === undefined || lesson.shotId === query.shotId) &&
      (escaped === undefined || escaped.test(lesson.feedback.text) || lesson.feedback.tags.some(tag => escaped.test(tag))) &&
      (tags.size === 0 || lesson.feedback.tags.some(tag => tags.has(tag.toLowerCase()))))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
    .slice(0, query.limit ?? 10);
}
