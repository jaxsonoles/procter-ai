/**
 * A tiny fake Canvas API for end-to-end tests. Mimics the behaviors that matter:
 * Link-header pagination, hidden tabs (403/404), files only reachable via HTML links,
 * and file downloads that redirect to a different storage host.
 */
import { join } from "node:path";

const FIX = join(import.meta.dir, "fixtures");
const future = new Date(Date.now() + 5 * 864e5).toISOString();
const past = new Date(Date.now() - 5 * 864e5).toISOString();

export interface FakeCanvas {
  baseUrl: string;
  storageAuthHeaders: (string | null)[];
  stop: () => void;
}

export function startFakeCanvas(token = "test-token"): FakeCanvas {
  const storageAuthHeaders: (string | null)[] = [];
  let port = 0;
  const api = (p: string) => `http://127.0.0.1:${port}/api/v1${p}`;

  const assignments = [
    {
      id: 501,
      course_id: 101,
      name: "Lab Report 2",
      description: '<p>See attached.</p><p><a href="/courses/101/files/9002/download">Lab2 instructions.docx</a></p>',
      due_at: future,
      points_possible: 50,
      submission_types: ["online_upload"],
      allowed_extensions: ["pdf"],
      assignment_group_id: 1,
      html_url: "http://canvas/courses/101/assignments/501",
      submission: { workflow_state: "unsubmitted", submitted_at: null, score: null, missing: false },
    },
    {
      id: 502,
      course_id: 101,
      name: "Essay 1: Cell Theory",
      description: "<p>Write a <strong>1200 word</strong> essay on the history of cell theory. Cite 3 sources.</p>",
      due_at: past,
      points_possible: 100,
      submission_types: ["online_text_entry"],
      assignment_group_id: 2,
      rubric: [{ id: "r1", description: "Thesis", points: 20, ratings: [{ points: 20, description: "Clear" }] }],
      submission: { workflow_state: "graded", submitted_at: past, score: 91, missing: false },
    },
    {
      id: 503,
      course_id: 101,
      name: "Midterm Exam",
      description: null,
      due_at: future,
      points_possible: 100,
      is_quiz_assignment: true,
      quiz_id: 77,
      assignment_group_id: 2,
    },
  ];

  const routes: Record<string, (url: URL) => Response> = {
    "/users/self/profile": () => json({ id: 1, name: "Test Student" }),
    "/courses": () =>
      json([
        {
          id: 101,
          name: "Intro to Biology",
          course_code: "BIO 101",
          term: { name: "Fall 2026" },
          syllabus_body:
            '<h2>Late policy</h2><p>Late work loses 10% per day, up to 3 days. Office hours: Tue 2-4pm in Sci 210.</p><p><a href="/courses/101/files/9001">Course schedule.pdf</a></p>',
          enrollments: [{ type: "student", computed_current_score: 91.5, computed_current_grade: "A-" }],
        },
      ]),
    "/courses/101/tabs": () => json([{ id: "home", label: "Home" }, { id: "modules", label: "Modules" }]),
    "/courses/101/sections": () => json([{ id: 11, name: "BIO 101 - 001" }]),
    "/courses/101/users": () =>
      json([
        { id: 7, name: "Dr. Ada Lovelace", email: "ada@school.edu", enrollments: [{ type: "TeacherEnrollment" }] },
        { id: 8, name: "Sam TA", email: "sam@school.edu", enrollments: [{ type: "TaEnrollment" }] },
      ]),
    "/courses/101/assignment_groups": () =>
      json([
        { id: 1, name: "Labs", group_weight: 30 },
        { id: 2, name: "Exams & Essays", group_weight: 70 },
      ]),
    "/courses/101/modules": () =>
      json([
        {
          id: 31,
          name: "Week 1: Cells",
          position: 1,
          items_count: 3,
          items: [
            { id: 1, title: "Week 1 notes", type: "Page", page_url: "week-1-notes" },
            { id: 2, title: "Lab Report 2", type: "Assignment", content_id: 501 },
            { id: 3, title: "Slides", type: "File", content_id: 9003 },
          ],
        },
      ]),
    "/courses/101/students/submissions": () =>
      json([
        {
          id: 1,
          assignment_id: 502,
          workflow_state: "graded",
          score: 91,
          submission_comments: [{ author_name: "Dr. Ada Lovelace", comment: "Great thesis, weak citations.", created_at: past }],
        },
      ]),
    "/courses/101/assignments": (u) => {
      // two pages to exercise Link pagination
      const page = Number(u.searchParams.get("page") ?? 1);
      if (page === 1) {
        return json(assignments.slice(0, 2), {
          link: `<${api("/courses/101/assignments")}?page=2&per_page=100>; rel="next", <${api("/courses/101/assignments")}?page=1>; rel="first"`,
        });
      }
      return json(assignments.slice(2));
    },
    "/courses/101/pages": () => forbidden(), // Pages tab hidden
    "/courses/101/front_page": () => notFound(),
    "/courses/101/pages/week-1-notes": () =>
      json({ url: "week-1-notes", title: "Week 1 notes", body: "<p>Mitochondria is the powerhouse of the cell.</p>" }),
    "/courses/101/files": () => forbidden(), // Files tab hidden
    "/announcements": () =>
      json([{ id: 601, title: "Lab moved to Thursday", message: "<p>This week's lab meets Thursday in room 210.</p>", posted_at: past }]),
    "/courses/101/discussion_topics": () =>
      json([{ id: 701, title: "Questions about Lab 2", message: "<p>Ask here.</p>", posted_at: past }]),
    "/courses/101/discussion_topics/701/view": () =>
      json({
        participants: [{ id: 7, display_name: "Dr. Ada Lovelace" }],
        view: [{ user_id: 7, message: "<p>Yes, graphs may be hand-drawn.</p>", created_at: past }],
      }),
    "/courses/101/quizzes": () => json([{ id: 77, title: "Midterm Exam", time_limit: 75, question_count: 40, due_at: future, assignment_id: 503 }]),
    "/calendar_events": () => json([{ id: 801, title: "Midterm review session", start_at: future, location_name: "Sci 100" }]),
    "/conversations": () => json([]),
    "/users/self/groups": () => json([]),
    "/courses/101/files/9001": () => fileMeta(9001, "Course schedule.pdf", "application/pdf"),
    "/courses/101/files/9002": () =>
      fileMeta(9002, "Lab2 instructions.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "/courses/101/files/9003": () => fileMeta(9003, "lecture1.mp4", "video/mp4", 900 * 1024 * 1024),
  };

  function fileMeta(id: number, name: string, type: string, size = 2000) {
    return json({
      id,
      display_name: name,
      filename: name,
      "content-type": type,
      size,
      updated_at: past,
      url: `http://127.0.0.1:${port}/files/${id}/download?verifier=abc`,
    });
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      // Signed storage host (different host name → client must not send the token)
      if (url.pathname.startsWith("/storage/")) {
        storageAuthHeaders.push(req.headers.get("authorization"));
        const id = url.pathname.split("/")[2];
        const file = id === "9001" ? "sample.pdf" : "sample.docx";
        return new Response(Bun.file(join(FIX, file)));
      }
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
      const dl = url.pathname.match(/^\/files\/(\d+)\/download$/);
      if (dl) return Response.redirect(`http://localhost:${port}/storage/${dl[1]}`, 302);
      const route = routes[url.pathname.replace(/^\/api\/v1/, "")];
      return route ? route(url) : notFound();
    },
  });
  port = server.port!;
  return { baseUrl: `http://127.0.0.1:${port}`, storageAuthHeaders, stop: () => server.stop(true) };
}

function json(body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });
}
const forbidden = () => new Response('{"status":"unauthorized"}', { status: 403 });
const notFound = () => new Response('{"errors":[{"message":"not found"}]}', { status: 404 });
