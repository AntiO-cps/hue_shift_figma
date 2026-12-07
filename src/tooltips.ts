export function mountTooltips(tooltip: HTMLElement) {
  let hovered: HTMLElement | undefined;
  let focused: HTMLElement | undefined;
  let anchor: HTMLElement | undefined;
  let timer: number | undefined;
  let described: { control: HTMLElement; previous: string | null } | undefined;

  function target(node: EventTarget | null) {
    return node instanceof Element ? node.closest<HTMLElement>('[data-tooltip]') ?? undefined : undefined;
  }

  function hide() {
    window.clearTimeout(timer);
    timer = undefined;
    tooltip.hidden = true;
    anchor = undefined;
    if (described) {
      const { control, previous } = described;
      if (previous === null) control.removeAttribute('aria-describedby');
      else control.setAttribute('aria-describedby', previous);
      described = undefined;
    }
  }

  function show(control: HTMLElement) {
    const text = control.dataset.tooltip;
    if (!text || !control.isConnected || !control.getClientRects().length) return;
    const dialog = control.closest('dialog[open]');
    const bounds = dialog?.getBoundingClientRect();
    const left = bounds?.left ?? 0;
    const top = bounds?.top ?? 0;
    const right = bounds?.right ?? document.documentElement.clientWidth;
    const bottom = bounds?.bottom ?? document.documentElement.clientHeight;
    const box = control.getBoundingClientRect();
    const gap = 8;

    (dialog ?? document.body).append(tooltip);
    tooltip.textContent = text;
    tooltip.style.position = dialog ? 'absolute' : 'fixed';
    tooltip.style.left = '0px';
    tooltip.style.top = '0px';
    tooltip.hidden = false;
    const { width, height } = tooltip.getBoundingClientRect();
    const x = Math.max(left + gap, Math.min(box.left + (box.width - width) / 2, right - width - gap));
    const above = box.top - height - gap;
    const below = box.bottom + gap;
    const y = above >= top + gap ? above : Math.max(top + gap, Math.min(below, bottom - height - gap));
    tooltip.style.left = `${x - left - (dialog?.clientLeft ?? 0)}px`;
    tooltip.style.top = `${y - top - (dialog?.clientTop ?? 0)}px`;

    const field = control instanceof HTMLLabelElement ? control.control ?? control : control;
    if (field.getAttribute('aria-label') !== text && field.getAttribute('aria-hidden') !== 'true') {
      const previous = field.getAttribute('aria-describedby');
      described = { control: field, previous };
      field.setAttribute('aria-describedby', [previous, tooltip.id].filter(Boolean).join(' '));
    }
  }

  function reveal(control: HTMLElement | undefined, delay: number) {
    if (anchor === control) return;
    hide();
    anchor = control;
    if (!control) return;
    if (delay) timer = window.setTimeout(() => show(control), delay);
    else show(control);
  }

  function dismiss() {
    hovered = focused = undefined;
    hide();
  }

  document.addEventListener('pointerover', event => {
    if (event.buttons || event.pointerType === 'touch') return;
    hovered = target(event.target);
    const button = event.target instanceof Element && event.target.closest('button');
    reveal(hovered ?? (button ? undefined : focused), hovered ? 350 : 0);
  });
  document.addEventListener('pointerout', event => {
    if (!hovered || target(event.target) !== hovered || target(event.relatedTarget) === hovered) return;
    hovered = undefined;
    reveal(focused, 0);
  });
  document.addEventListener('focusin', event => {
    if (!(event.target instanceof Element) || !event.target.matches(':focus-visible')) return;
    focused = target(event.target);
    reveal(focused ?? hovered, 0);
  });
  document.addEventListener('focusout', event => {
    if (!focused || focused !== target(event.target)) return;
    focused = undefined;
    reveal(hovered, 350);
  });
  document.addEventListener('pointerdown', dismiss, true);
  document.addEventListener('scroll', dismiss, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') dismiss(); }, true);
  window.addEventListener('blur', dismiss);
  window.addEventListener('resize', dismiss);
  return dismiss;
}
