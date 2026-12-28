function scrollHost(container) {
  let candidate;
  for (let element = container; element; element = element.parentElement) {
    if (element.clientHeight && /auto|scroll/.test(getComputedStyle(element).overflowY)) {
      candidate ??= element;
      if (element.scrollHeight > element.clientHeight + 1) return element;
    }
  }
  const page = container.ownerDocument?.scrollingElement;
  return page?.scrollHeight > page?.clientHeight + 1 ? page : candidate || page;
}
function viewportTop(host, container) {
  return host === container.ownerDocument?.scrollingElement
    ? 0
    : host.getBoundingClientRect?.().top || 0;
}

// Capture immediately before synchronous DOM updates, so user scrolling during
// network requests is respected. Re-resolve the host after layout changes.
export function preserveConversationScroll(container, { scrollContainer, prepend = false } = {}) {
  if (!container || container.getClientRects?.().length === 0) return () => {};
  const host = scrollContainer || scrollHost(container);
  if (!host?.clientHeight) return () => {};
  const top = host.scrollTop,
    height = host.scrollHeight;
  const following = height - top - host.clientHeight < 90;
  const page = container.ownerDocument?.scrollingElement;
  const outer =
    page && page !== host && page.clientHeight && page.scrollHeight > page.clientHeight
      ? {
          top: page.scrollTop,
          following: page.scrollHeight - page.scrollTop - page.clientHeight < 90,
        }
      : undefined;
  const viewport = viewportTop(host, container);
  const anchor = [...container.children].find((element) => {
    if (!element.dataset?.scrollKey) return false;
    const box = element.getBoundingClientRect();
    return box.bottom > viewport && box.top < viewport + host.clientHeight;
  });
  const key = anchor?.dataset.scrollKey;
  const offset = anchor ? anchor.getBoundingClientRect().top - viewport : 0;
  return () => {
    const current = scrollContainer || scrollHost(container);
    if (!current?.clientHeight) return;
    let next;
    if (following && !prepend) next = current.scrollHeight;
    else {
      const replacement =
        key && [...container.children].find((element) => element.dataset?.scrollKey === key);
      if (replacement) {
        const desired =
          current === host ? offset : Math.max(0, Math.min(offset, current.clientHeight - 1));
        next =
          current.scrollTop +
          replacement.getBoundingClientRect().top -
          viewportTop(current, container) -
          desired;
      } else next = top + (prepend ? current.scrollHeight - height : 0);
    }
    if (current.scrollTo) current.scrollTo({ top: next, behavior: 'instant' });
    else current.scrollTop = next;
    if (outer && page !== current) {
      const pageTop = outer.following ? page.scrollHeight : outer.top;
      if (page.scrollTo) page.scrollTo({ top: pageTop, behavior: 'instant' });
      else page.scrollTop = pageTop;
    }
  };
}

// Keep the actual message subtree (including formatted Markdown, focus and
// open details) until its source event or tool group changes.
const itemSignatures = new WeakMap();
export function createTranscriptPatch(container) {
  const old = new Map([...container.children].map((child) => [child.dataset.scrollKey, child]));
  const next = [];
  function keep(key, signature, create) {
    const prior = old.get(key);
    const element = prior && itemSignatures.get(prior) === signature ? prior : create(prior);
    if (element !== prior) {
      element.dataset.scrollKey = key;
    }
    itemSignatures.set(element, signature);
    next.push(element);
  }

  function commit() {
    const retained = new Set(next);
    for (const element of old.values()) if (!retained.has(element)) element.remove();
    let cursor = container.firstElementChild;
    for (const element of next) {
      if (element !== cursor) container.insertBefore(element, cursor);
      cursor = element.nextElementSibling;
    }
  }
  return { keep, commit };
}
