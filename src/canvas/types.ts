/**
 * Zod schemas for the Canvas objects we read fields from.
 * They are "loose": unknown fields pass through untouched, so the full raw
 * object is still archived in `canvas_objects` while our code stays type-safe.
 */
import { z } from "zod";

const id = z.union([z.number(), z.string()]).transform(Number);
const str = z.string().nullish();
const num = z.number().nullish();

export const Term = z.looseObject({ id: id.nullish(), name: str, start_at: str, end_at: str });

export const UserRef = z.looseObject({
  id,
  name: str,
  display_name: str,
  short_name: str,
  sortable_name: str,
  email: str,
  login_id: str,
  pronouns: str,
  bio: str,
  avatar_url: str,
  html_url: str,
  enrollments: z.array(z.looseObject({ type: str, role: str, course_section_id: num })).nullish(),
});
export type UserRef = z.infer<typeof UserRef>;

export const Course = z.looseObject({
  id,
  name: z.string().default("Untitled course"),
  course_code: str,
  original_name: str,
  workflow_state: str,
  start_at: str,
  end_at: str,
  time_zone: str,
  syllabus_body: str,
  public_description: str,
  default_view: str,
  term: Term.nullish(),
  teachers: z.array(UserRef.partial({ id: true })).nullish(),
  enrollments: z
    .array(
      z.looseObject({
        type: str,
        role: str,
        computed_current_score: num,
        computed_final_score: num,
        computed_current_grade: str,
        computed_final_grade: str,
      }),
    )
    .nullish(),
});
export type Course = z.infer<typeof Course>;

export const Rubric = z
  .array(
    z.looseObject({
      id: str,
      description: str,
      long_description: str,
      points: num,
      ratings: z.array(z.looseObject({ description: str, long_description: str, points: num })).nullish(),
    }),
  )
  .nullish();

export const Submission = z.looseObject({
  id: id.nullish(),
  assignment_id: id.nullish(),
  workflow_state: str,
  submitted_at: str,
  graded_at: str,
  score: num,
  grade: str,
  late: z.boolean().nullish(),
  missing: z.boolean().nullish(),
  excused: z.boolean().nullish(),
  attempt: num,
  submission_comments: z
    .array(z.looseObject({ author_name: str, comment: str, created_at: str }))
    .nullish(),
});
export type Submission = z.infer<typeof Submission>;

export const Assignment = z.looseObject({
  id,
  course_id: id,
  name: z.string().default("Untitled assignment"),
  description: str,
  html_url: str,
  due_at: str,
  unlock_at: str,
  lock_at: str,
  created_at: str,
  updated_at: str,
  points_possible: num,
  grading_type: str,
  submission_types: z.array(z.string()).nullish(),
  allowed_extensions: z.array(z.string()).nullish(),
  allowed_attempts: num,
  assignment_group_id: id.nullish(),
  position: num,
  published: z.boolean().nullish(),
  locked_for_user: z.boolean().nullish(),
  lock_explanation: str,
  is_quiz_assignment: z.boolean().nullish(),
  quiz_id: id.nullish(),
  discussion_topic: z.looseObject({ id }).nullish(),
  external_tool_tag_attributes: z.looseObject({ url: str }).nullish(),
  rubric: Rubric,
  submission: Submission.nullish(),
  all_dates: z.array(z.looseObject({ due_at: str, title: str, base: z.boolean().nullish() })).nullish(),
});
export type Assignment = z.infer<typeof Assignment>;

export const AssignmentGroup = z.looseObject({
  id,
  name: z.string(),
  group_weight: num,
  position: num,
  rules: z.record(z.string(), z.unknown()).nullish(),
});
export type AssignmentGroup = z.infer<typeof AssignmentGroup>;

export const ModuleItem = z.looseObject({
  id,
  module_id: id.nullish(),
  title: z.string().default(""),
  type: z.string(), // File | Page | Discussion | Assignment | Quiz | SubHeader | ExternalUrl | ExternalTool
  content_id: id.nullish(),
  page_url: str,
  external_url: str,
  html_url: str,
  url: str,
  position: num,
  indent: num,
  completion_requirement: z.looseObject({ type: str, completed: z.boolean().nullish() }).nullish(),
  content_details: z.looseObject({ due_at: str, points_possible: num, locked_for_user: z.boolean().nullish() }).nullish(),
});
export type ModuleItem = z.infer<typeof ModuleItem>;

export const Module = z.looseObject({
  id,
  name: z.string().default("Untitled module"),
  position: num,
  unlock_at: str,
  state: str,
  items_count: num,
  items: z.array(ModuleItem).nullish(),
});
export type Module = z.infer<typeof Module>;

export const Page = z.looseObject({
  page_id: id.nullish(),
  url: z.string(),
  title: z.string().default("Untitled page"),
  body: str,
  html_url: str,
  updated_at: str,
  front_page: z.boolean().nullish(),
  locked_for_user: z.boolean().nullish(),
});
export type Page = z.infer<typeof Page>;

export const Attachment = z.looseObject({
  id,
  display_name: str,
  filename: str,
  url: str,
  size: num,
  "content-type": str,
  content_type: str,
  updated_at: str,
  modified_at: str,
  folder_id: id.nullish(),
  locked_for_user: z.boolean().nullish(),
});
export type Attachment = z.infer<typeof Attachment>;

export const DiscussionTopic = z.looseObject({
  id,
  title: z.string().default("Untitled discussion"),
  message: str,
  html_url: str,
  posted_at: str,
  last_reply_at: str,
  delayed_post_at: str,
  user_name: str,
  author: z.looseObject({ display_name: str }).nullish(),
  assignment_id: id.nullish(),
  attachments: z.array(Attachment).nullish(),
  is_announcement: z.boolean().nullish(),
  context_code: str,
  discussion_subentry_count: num,
});
export type DiscussionTopic = z.infer<typeof DiscussionTopic>;

export const Quiz = z.looseObject({
  id,
  title: z.string().default("Untitled quiz"),
  description: str,
  html_url: str,
  quiz_type: str,
  time_limit: num,
  allowed_attempts: num,
  question_count: num,
  points_possible: num,
  due_at: str,
  unlock_at: str,
  lock_at: str,
  assignment_id: id.nullish(),
});
export type Quiz = z.infer<typeof Quiz>;

export const CalendarEvent = z.looseObject({
  id: z.union([z.number(), z.string()]).transform(String),
  title: z.string().default("Untitled event"),
  description: str,
  start_at: str,
  end_at: str,
  location_name: str,
  location_address: str,
  context_code: str,
  html_url: str,
  all_day: z.boolean().nullish(),
});
export type CalendarEvent = z.infer<typeof CalendarEvent>;

export const Section = z.looseObject({ id, name: z.string(), start_at: str, end_at: str });

export const Tab = z.looseObject({ id: z.string(), label: z.string(), type: str, html_url: str, hidden: z.boolean().nullish() });
export type Tab = z.infer<typeof Tab>;

export const Conversation = z.looseObject({
  id,
  subject: str,
  last_message_at: str,
  context_name: str,
  context_code: str,
  participants: z.array(z.looseObject({ id, name: str })).nullish(),
  messages: z
    .array(z.looseObject({ id, author_id: id.nullish(), body: str, created_at: str }))
    .nullish(),
});
export type Conversation = z.infer<typeof Conversation>;

/** Parse an array leniently: keep the items that validate, report the rest. */
export function parseMany<S extends z.ZodType>(schema: S, items: unknown[]): z.infer<S>[] {
  const out: z.infer<S>[] = [];
  for (const item of items) {
    const r = schema.safeParse(item);
    if (r.success) out.push(r.data);
  }
  return out;
}
