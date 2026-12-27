import { test } from 'node:test';
import assert from 'node:assert/strict';

const module = () =>
  import(new URL('../src/web/public/transcript-scroll.js', import.meta.url).href);
class Scroller {
  clientHeight = 400;
  scrollHeight = 2000;
  top = 0;
  viewportTop = 100;
  children: any[] = [];
  parentElement?: Scroller;
  ownerDocument?: { scrollingElement: Scroller };
  overflowY = 'auto';
  get scrollTop() {
    return this.top;
  }
  set scrollTop(value: number) {
    this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
  }
  getBoundingClientRect() {
    return { top: this.viewportTop, bottom: this.viewportTop + this.clientHeight };
  }
  scrollTo(options: { top: number }) {
    this.scrollTop = options.top;
  }
  row(key: string, offset: number) {
    return {
      dataset: { scrollKey: key },
      getBoundingClientRect: () => ({
        top: this.viewportTop + offset - this.scrollTop,
        bottom: this.viewportTop + offset - this.scrollTop + 180,
      }),
    };
  }
}

test('refresh after approval keeps a conversation following the latest message', async () => {
  const { preserveConversationScroll } = await module();
  const view = new Scroller();
  view.scrollTop = 1600;
  const restore = preserveConversationScroll(view, { scrollContainer: view });
  view.scrollTop = 0;
  view.scrollHeight = 2300;
  restore();
  assert.equal(view.scrollTop, 1900);
});

test('rebuilding the transcript retains a historical reading position', async () => {
  const { preserveConversationScroll } = await module();
  const view = new Scroller();
  view.scrollTop = 320;
  const restore = preserveConversationScroll(view, { scrollContainer: view });
  view.scrollTop = 0;
  view.scrollHeight = 2400;
  restore();
  assert.equal(view.scrollTop, 320);
});

test('a stable message anchor preserves reading when content above it changes height', async () => {
  const { preserveConversationScroll } = await module();
  const view = new Scroller();
  view.scrollTop = 450;
  view.children = [view.row('old', 200), view.row('reading', 500)];
  const restore = preserveConversationScroll(view, { scrollContainer: view });
  view.scrollTop = 0;
  view.scrollHeight = 2400;
  view.children = [view.row('old', 200), view.row('reading', 700)];
  restore();
  assert.equal(view.scrollTop, 650);
});

test('loading earlier messages preserves position instead of following the new bottom', async () => {
  const { preserveConversationScroll } = await module();
  const view = new Scroller();
  view.scrollTop = 100;
  const restore = preserveConversationScroll(view, { scrollContainer: view, prepend: true });
  view.scrollTop = 0;
  view.scrollHeight = 2400;
  restore();
  assert.equal(view.scrollTop, 500);
});

test('closing approval cards transfers following position from page scrolling to the transcript', async () => {
  const { preserveConversationScroll } = await module();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: (element: Scroller) => ({ overflowY: element.overflowY }),
  });
  try {
    const page = new Scroller();
    page.clientHeight = 600;
    page.scrollHeight = 1800;
    page.viewportTop = 0;
    page.scrollTop = 1200;
    const transcript = new Scroller();
    transcript.clientHeight = transcript.scrollHeight = 2400;
    transcript.ownerDocument = { scrollingElement: page };
    const restore = preserveConversationScroll(transcript);
    page.scrollTop = 0;
    page.scrollHeight = 600;
    transcript.clientHeight = 500;
    restore();
    assert.equal(transcript.scrollTop, 1900);
  } finally {
    if (old) Object.defineProperty(globalThis, 'getComputedStyle', old);
    else Reflect.deleteProperty(globalThis, 'getComputedStyle');
  }
});

test('approval refresh also retains the outer page position on a small screen', async () => {
  const { preserveConversationScroll } = await module();
  const page = new Scroller();
  page.clientHeight = 600;
  page.scrollHeight = 2200;
  page.scrollTop = 500;
  const transcript = new Scroller();
  transcript.scrollTop = 700;
  transcript.ownerDocument = { scrollingElement: page };
  const restore = preserveConversationScroll(transcript, { scrollContainer: transcript });
  page.scrollTop = 0;
  page.scrollHeight = 2400;
  transcript.scrollTop = 0;
  transcript.scrollHeight = 2300;
  restore();
  assert.equal(transcript.scrollTop, 700);
  assert.equal(page.scrollTop, 500);
});

test('a new tool or status change leaves existing Markdown nodes mounted', async () => {
  const { createTranscriptPatch } = await module();
  const children: Row[] = [];
  class Row {
    dataset: { scrollKey?: string } = {};
    open = false;
    get nextElementSibling() {
      return children[children.indexOf(this) + 1] ?? null;
    }
    remove() {
      children.splice(children.indexOf(this), 1);
    }
  }
  const container = {
    children,
    get firstElementChild() {
      return children[0] ?? null;
    },
    insertBefore(row: Row, before: Row | null) {
      assert.ok(!children.includes(row), 'unchanged nodes should not be moved');
      children.splice(before ? children.indexOf(before) : children.length, 0, row);
    },
  };
  let markdown = 0;
  const render = (tools: string, prepend = false) => {
    const { keep, commit } = createTranscriptPatch(container);
    if (prepend) keep('older', 1, () => new Row());
    for (let i = 0; i < 120; i++)
      keep(String(i), i, () => {
        markdown++;
        return new Row();
      });
    if (tools) keep('tools:run', tools, () => new Row());
    commit();
  };
  render('');
  children[20]!.open = true;
  const original = children.slice();
  render('running');
  const group = children.at(-1);
  render('completed', true);
  assert.notEqual(children.at(-1), group);
  assert.equal(markdown, 120);
  assert.ok(children[21]!.open);
  for (const [i, row] of original.entries()) assert.equal(children[i + 1], row);
});
