// Bringing a course in: the course becomes a section of a notebook, each assignment a page in it (with the due date,
// the link, and the instructions at the top), and the assignments with a due date go to Upcoming. Doing it again
// updates what the school changed and leaves everything the person wrote on a page alone.

import type { PagesClient } from '../../../platform/types';
import { NOTES_LIMITS } from '../../../services/notes/types';
import type { NodeId, NotesService } from '../../../services/notes/types';
import { t } from '../../../strings/t';
import { dueAt } from '../../tools/flags';
import type { UpcomingItem } from '../../tools';
import type { AccountsHost } from '../host';
import { cleanTitle, findOrCreate, updateHeader, createPage } from '../notebook';
import { loadState, saveState } from '../state';
import type { Assignment, Course } from './types';
import { currentLocale } from '../../../state/language';

export const STATE_NAME = 'lms.courses';

interface AssignmentState {
  page: string;
  /** The blocks the sync wrote at the top of the page. */
  header: string[];
  /** The mark of the text written in each, so what the person adds to one is seen. */
  marks?: string[];
}

interface CourseState {
  section: string;
  assignments: Record<string, AssignmentState>;
  /** The source of its items in Upcoming, for a course from before the school was part of the key. */
  upcoming?: string;
}

interface LmsState {
  courses: Record<string, CourseState>;
}

export interface BringDeps {
  notes: NotesService;
  pages: PagesClient;
  host: AccountsHost;
  /** Puts items in Upcoming, replacing those of the same source. */
  setUpcoming(source: string, items: UpcomingItem[]): { added: number; removed: number; changed: number };
  zone?: string;
}

export interface BringResult {
  pages: number;
  dated: number;
  section: NodeId;
}

const keyOf = ({ service, school, id }: Course): string => [service, ...(school ? [school] : []), id].join(':');

/** The pages link to the school, which tells whose course an entry without a school is. */
async function linksTo(deps: BringDeps, known: CourseState, school: string): Promise<boolean> {
  for (const { page } of Object.values(known.assignments)) {
    if (!(await deps.notes.get(page as NodeId))) continue;
    const open = await deps.pages.open(page, { viewport: null });
    const found = open.initial.blocks.some((block) => String(block.data.markdown ?? '').includes(`${school}/`));
    await open.close();
    if (found) return true;
  }
  return false;
}

/** Moves the entry of a course brought in before the school was part of the key to its new key. */
async function adoptEarlier(deps: BringDeps, state: LmsState, course: Course): Promise<void> {
  const key = keyOf(course);
  const old = keyOf({ ...course, school: undefined });
  const earlier = state.courses[old];
  if (!course.school || !earlier || state.courses[key]) return;
  if (!(await linksTo(deps, earlier, course.school))) return;
  state.courses[key] = { ...earlier, upcoming: old };
  delete state.courses[old];
}

/** The words for when something is due, in the viewer's zone. */
export function dueText(iso: string | null, zone: string): string {
  if (!iso) return t('accounts.lms.page.noDue');
  const when = new Date(iso);
  return t('accounts.lms.page.due', {
    when: when.toLocaleString(currentLocale(), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: zone,
    }),
  });
}

function header(assignment: Assignment, serviceLabel: string, zone: string): string[] {
  const blocks = [dueText(assignment.due, zone)];
  if (assignment.submitted) blocks.push(t('accounts.lms.page.submitted'));
  if (assignment.url) blocks.push(t('accounts.lms.page.open', { service: serviceLabel, link: assignment.url }));
  if (assignment.text) blocks.push(assignment.text);
  return blocks;
}

/** The section named after the course. When another school's course has it, the school is in the name too. */
async function sectionFor(deps: BringDeps, notebook: NodeId, course: Course, label: string, state: LmsState) {
  const title = cleanTitle(course.name, label);
  const section = await findOrCreate(deps.notes, notebook, 'section', title);
  const own = keyOf({ ...course, id: '' });
  const taken = Object.entries(state.courses).some(([key, one]) => one.section === section.id && !key.startsWith(own));
  if (!taken) return section;
  const school = ` (${course.school?.replace(/^https?:\/\//, '') ?? label})`;
  const named = title.slice(0, NOTES_LIMITS.titleLength - school.length) + school;
  return findOrCreate(deps.notes, notebook, 'section', named);
}

/** Writes the course and its assignments into the notebook and Upcoming. */
export async function bringCourse(
  deps: BringDeps,
  notebook: NodeId,
  course: Course,
  serviceLabel: string,
  assignments: readonly Assignment[],
): Promise<BringResult> {
  const zone = deps.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const state = await loadState<LmsState>(STATE_NAME, { courses: {} }, deps.host);
  await adoptEarlier(deps, state, course);
  const key = keyOf(course);
  const known = state.courses[key];
  const source = known?.upcoming ?? key;
  const knownSection = known ? await deps.notes.get(known.section as NodeId) : null;
  const section = knownSection ?? (await sectionFor(deps, notebook, course, serviceLabel, state));
  const courseState: CourseState = {
    section: section.id,
    assignments: knownSection ? (known?.assignments ?? {}) : {},
    upcoming: known?.upcoming,
  };
  state.courses[key] = courseState;

  for (const assignment of assignments) {
    const blocks = header(assignment, serviceLabel, zone);
    const earlier = courseState.assignments[assignment.id];
    const existing = earlier ? await deps.notes.get(earlier.page as NodeId) : null;
    if (existing && earlier) {
      const written = { blocks: earlier.header, marks: earlier.marks };
      const now = await updateHeader(deps.pages, earlier.page, written, blocks);
      Object.assign(earlier, { header: now.blocks, marks: now.marks } satisfies Partial<AssignmentState>);
      // The heading stays in step with the school when the assignment is renamed.
      if (existing.title !== cleanTitle(assignment.title, assignment.title)) {
        await deps.notes.rename(existing.id, cleanTitle(assignment.title, t('accounts.lms.untitled')));
      }
    } else {
      const page = await createPage(
        deps.notes,
        deps.pages,
        section.id,
        assignment.title || t('accounts.lms.untitled'),
        [],
      );
      const made = await updateHeader(deps.pages, page.id, { blocks: [] }, blocks);
      courseState.assignments[assignment.id] = { page: page.id, header: made.blocks, marks: made.marks };
    }
    await saveState(STATE_NAME, state, deps.host);
  }

  // Upcoming has the ones that are due and not yet handed in.
  const items: UpcomingItem[] = assignments
    .filter((one) => one.due !== null)
    .map((one) => ({
      id: `${source}:${one.id}`,
      title: `${one.title || t('accounts.lms.untitled')} (${course.name})`,
      due: dueAt(new Date(one.due ?? 0).getTime(), zone),
      done: one.submitted,
      kind: 'task',
    }));
  deps.setUpcoming(source, items);
  return { pages: assignments.length, dated: items.length, section: section.id };
}
