import assert from 'node:assert/strict';

// Keep actual parent/sibling relationships so replacing or moving a card is observable.
class Element {
  children: Element[] = [];
  parent?: Element;
  dataset: Record<string, string> = {};
  classList = new (class extends Set<string> {
    remove(...keys: string[]) {
      for (const key of keys) this.delete(key);
    }
  })();
  listeners = new Map<string, () => void>();
  onclick?: () => unknown;
  open = false;
  hidden = false;
  ownerDocument = doc;
  constructor(
    readonly tag: string,
    private literal = '',
  ) {}
  set innerHTML(_: string) {
    assert.fail('unexpected HTML parsing');
  }
  set textContent(text: string) {
    this.replaceChildren(doc.createTextNode(text));
  }
  get textContent(): string {
    return this.literal + this.children.map((c) => c.textContent).join('');
  }
  get firstElementChild() {
    return this.children[0];
  }
  get nextElementSibling(): Element | undefined {
    return this.parent?.children[this.parent.children.indexOf(this) + 1];
  }
  setAttribute(name: string, value: string) {
    this.dataset[name] = value;
  }
  addEventListener(name: string, fn: () => void) {
    this.listeners.set(name, fn);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  insertBefore(el: Element, next?: Element) {
    el.remove();
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, el);
    el.parent = this;
  }
  append(...elements: Element[]) {
    for (const child of elements) {
      if (child.tag === '#fragment') this.append(...child.children);
      else this.insertBefore(child);
    }
  }
  replaceChildren(...elements: Element[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...elements);
  }
  all(): Element[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll() {
    return this.all().filter((e) => e.open);
  }
  find(cls: string) {
    const result = this.all().find((e) => e.classList.has(cls));
    assert.ok(result, cls);
    return result;
  }
  contains(el: Element) {
    return this.all().includes(el);
  }
}
export const doc = {
  createElement: (tag: string) => new Element(tag),
  createTextNode: (text: string) => new Element('#text', text),
  createDocumentFragment: () => new Element('#fragment'),
};
export function node(tag: string, cls = '', text?: string) {
  const el = new Element(tag);
  for (const name of cls.split(' ')) el.classList.add(name);
  if (text !== undefined) el.textContent = text;
  return el;
}

export const diffControlIds = `
  work-diff-toggle work-worktree work-worktree-label
  diff-drawer diff-close diff-refresh diff-branch diff-worktree-meta diff-worktree-remove
  diff-controls diff-scope diff-checkpoint-select diff-filter diff-all diff-search
  diff-copy-patch diff-status-msg diff-notice diff-files diff-content diff-running
  diff-commit-form diff-commit-msg diff-commit-submit diff-revert-btn
`
  .trim()
  .split(/\s+/);

export const analyticsControlIds = `
  analytics-page analytics-refresh analytics-export-csv
  analytics-export-json analytics-range analytics-agent
  analytics-model analytics-workspace analytics-status
  analytics-status-bar analytics-report analytics-kpis
  analytics-insights analytics-trend-metric analytics-trend-chart
  analytics-trend-legend analytics-agent-bars analytics-agent-table
  analytics-rank-tabs analytics-rank-body analytics-drilldown
  analytics-drilldown-title analytics-drilldown-open analytics-drilldown-close
  analytics-drilldown-body
`
  .trim()
  .split(/\s+/);

export const composerOpsControlIds = `
  ops-live-board task-dependencies-banner plan-approve-banner plan-approve-execute
  composer-attachments composer-popover composer-file-input composer-attach composer-plan-toggle
  command-palette command-palette-input command-palette-list command-palette-hint
  shortcuts-dialog shortcuts-title shortcuts-close
`
  .trim()
  .split(/\s+/);

export const scriptsControlIds = `
  project-scripts-open scripts-dialog scripts-title scripts-target scripts-status scripts-list
  scripts-output-wrap scripts-output-title scripts-copy-output scripts-output scripts-refresh scripts-close
`
  .trim()
  .split(/\s+/);
