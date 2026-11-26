// Read-only layout probes for exploring rendered web interfaces.
// Evaluate this file in the page under test (browser devtools, Playwright
// page.evaluate, or an agent's JavaScript tool). It defines
// globalThis.visualProbes and changes nothing on the page.
// Every probe returns plain data; interpretation belongs to the explorer.

(() => {
  const BOX_TAGS = /^(IMG|SVG|INPUT|BUTTON|SELECT|TEXTAREA|PROGRESS|METER|CANVAS|VIDEO|HR|IFRAME)$/i;
  const SPACING_PROPS = [
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'rowGap', 'columnGap',
  ];
  const DEFAULT_SCALE = [0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 56, 64, 80, 96];
  const DEFAULT_STYLE_PROPS = [
    'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color',
    'backgroundColor', 'borderRadius', 'paddingTop', 'paddingLeft', 'height',
  ];

  const resolveRoot = (root) => {
    if (!root) return document.body;
    if (typeof root === 'string') {
      const found = document.querySelector(root);
      if (!found) throw new Error(`visualProbes: no element matches "${root}"`);
      return found;
    }
    return root;
  };

  const isRendered = (el) => {
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.opacity !== '0';
  };

  // A box the eye can see: background, border, shadow, or a replaced/control element.
  const paintsBox = (el) => {
    const s = getComputedStyle(el);
    return s.backgroundColor !== 'rgba(0, 0, 0, 0)'
      || s.backgroundImage !== 'none'
      || s.boxShadow !== 'none'
      || ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(s[`border${side}Width`]) > 0)
      || BOX_TAGS.test(el.tagName);
  };

  const hasOwnText = (el) => [...el.childNodes]
    .some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());

  const describe = (el) => {
    const id = el.id ? `#${el.id}` : '';
    const cls = el.classList && el.classList.length ? `.${[...el.classList].slice(0, 2).join('.')}` : '';
    const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()}${id}${cls}${text ? ` "${text.slice(0, 40)}"` : ''}`;
  };

  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
  };

  const elementsIn = (root, predicate) => [root, ...root.querySelectorAll('*')]
    .filter((el) => isRendered(el) && predicate(el));

  const groupBy = (items, keyOf) => items.reduce((groups, item) => {
    const key = keyOf(item);
    return { ...groups, [key]: [...(groups[key] || []), item] };
  }, {});

  // Nearest ancestor that paints a box: the surface an element visually sits on.
  const visualParent = (el) => {
    let current = el.parentElement;
    while (current && current !== document.documentElement) {
      if (paintsBox(current)) return current;
      current = current.parentElement;
    }
    return document.documentElement;
  };

  const pairs = (items) => items.flatMap((a, i) => items.slice(i + 1).map((b) => [a, b]));

  // Edges of sibling boxes on the same surface that sit close to, but not on,
  // each other. A gap of a few pixels usually means two edges were meant to
  // line up. Boxes nested in one another are not compared: their offset is padding.
  const nearMissEdges = (root, { min = 1, max = 32 } = {}) => {
    const boxes = elementsIn(resolveRoot(root), paintsBox).map((el) => ({ el, rect: rectOf(el) }));
    const surfaces = Object.values(groupBy(boxes.map((box, index) => ({ ...box, index })), (box) => {
      const parent = visualParent(box.el);
      const parentIndex = boxes.findIndex((other) => other.el === parent);
      return parentIndex === -1 ? `outside:${describe(parent)}` : `box:${parentIndex}`;
    }));
    return surfaces.flatMap((siblings) => pairs(siblings).flatMap(([a, b]) => ['left', 'right', 'top', 'bottom']
      .map((side) => ({ side, gap: Math.abs(a.rect[side] - b.rect[side]) }))
      .filter(({ gap }) => gap >= min && gap <= max)
      .map(({ side, gap }) => ({
        side,
        gap,
        first: `${describe(a.el)} @${a.rect[side]}`,
        second: `${describe(b.el)} @${b.rect[side]}`,
      }))));
  };

  const outermostPainted = (container) => {
    const painted = elementsIn(container, paintsBox);
    return painted.filter((el) => !painted.some((other) => other !== el && other.contains(el)));
  };

  // Grid and flex items whose visible box leaves part of the item's width empty
  // while a sibling's visible box fills its own. Typical cause: a control sized
  // to its content (fit-content, inline-flex) inside a stretched track.
  const unevenFill = (root, { tolerance = 2 } = {}) => elementsIn(resolveRoot(root), (el) => /grid|flex/.test(getComputedStyle(el).display))
    .flatMap((container) => {
      const items = [...container.children].filter(isRendered).map((item) => {
        const painted = outermostPainted(item);
        if (!painted.length) return null;
        const box = item.getBoundingClientRect();
        const rects = painted.map((el) => el.getBoundingClientRect());
        return {
          item,
          painted,
          slackLeft: Math.round(Math.min(...rects.map((r) => r.left)) - box.left),
          slackRight: Math.round(box.right - Math.max(...rects.map((r) => r.right))),
        };
      }).filter(Boolean);
      const fills = ({ slackLeft, slackRight }) => slackLeft <= tolerance && slackRight <= tolerance;
      if (items.length < 2 || !items.some(fills)) return [];
      return items.filter((entry) => !fills(entry)).map(({ item, painted, slackLeft, slackRight }) => ({
        container: describe(container),
        item: describe(item),
        visibleBox: painted.map(describe),
        emptyLeft: slackLeft,
        emptyRight: slackRight,
        filledBySiblings: items.filter(fills).map((entry) => describe(entry.item)),
      }));
    });

  // Offsets of each visible box from its parent's content edges.
  const insetsFromParent = (root) => elementsIn(resolveRoot(root), paintsBox)
    .filter((el) => el.parentElement)
    .map((el) => {
      const parent = el.parentElement;
      const p = parent.getBoundingClientRect();
      const ps = getComputedStyle(parent);
      const r = el.getBoundingClientRect();
      const contentLeft = p.left + parseFloat(ps.borderLeftWidth) + parseFloat(ps.paddingLeft);
      const contentRight = p.right - parseFloat(ps.borderRightWidth) - parseFloat(ps.paddingRight);
      return {
        element: describe(el),
        parent: describe(parent),
        leftInset: Math.round(r.left - contentLeft),
        rightInset: Math.round(contentRight - r.right),
      };
    });

  // Content cut off by its own box: overflow hidden or clip, ellipsis, or a scroll container.
  const clippedContent = (root) => elementsIn(resolveRoot(root), (el) => {
    const s = getComputedStyle(el);
    const clips = /hidden|clip|auto|scroll/.test(`${s.overflowX} ${s.overflowY}`) || s.textOverflow === 'ellipsis';
    return clips && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
  }).map((el) => {
    const s = getComputedStyle(el);
    return {
      element: describe(el),
      overflow: `${s.overflowX}/${s.overflowY}`,
      ellipsis: s.textOverflow === 'ellipsis',
      hiddenWidth: el.scrollWidth - el.clientWidth,
      hiddenHeight: el.scrollHeight - el.clientHeight,
    };
  });

  // Boxes that extend past the viewport sideways, and whether the page scrolls horizontally.
  const horizontalOverflow = () => {
    const viewport = document.documentElement.clientWidth;
    if (!viewport) return { measurable: false, reason: 'viewport width is 0; the page is probably in a hidden or background tab' };
    const offenders = elementsIn(document.body, () => true)
      .map((el) => ({ el, rect: rectOf(el) }))
      .filter(({ rect }) => rect.right > viewport + 1 || rect.left < -1)
      .filter(({ el }, _, all) => !all.some((other) => other.el !== el && other.el.contains(el)))
      .map(({ el, rect }) => ({ element: describe(el), left: rect.left, right: rect.right }));
    return {
      viewportWidth: viewport,
      pageScrollWidth: document.documentElement.scrollWidth,
      pageScrollsSideways: document.documentElement.scrollWidth > viewport,
      offenders,
    };
  };

  // Pairs of text-bearing elements whose boxes overlap.
  const overlappingText = (root) => {
    const leaves = elementsIn(resolveRoot(root), hasOwnText).map((el) => ({ el, r: el.getBoundingClientRect() }));
    return leaves.flatMap((a, i) => leaves.slice(i + 1)
      .filter((b) => !a.el.contains(b.el) && !b.el.contains(a.el))
      .map((b) => ({
        a, b,
        width: Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left),
        height: Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top),
      }))
      .filter(({ width, height }) => width > 1 && height > 1)
      .map(({ a: first, b: second, width, height }) => ({
        first: describe(first.el),
        second: describe(second.el),
        overlap: `${Math.round(width)}x${Math.round(height)}`,
      })));
  };

  // Margins, paddings and gaps that fall outside a spacing scale.
  const offScaleSpacing = (root, scale = DEFAULT_SCALE) => elementsIn(resolveRoot(root), () => true)
    .flatMap((el) => {
      const s = getComputedStyle(el);
      return SPACING_PROPS
        .map((prop) => ({ prop, value: parseFloat(s[prop]) }))
        .filter(({ value }) => Number.isFinite(value) && value !== 0)
        .filter(({ value }) => !scale.includes(Math.abs(Math.round(value))))
        .map(({ prop, value }) => ({ element: describe(el), prop, px: value }));
    });

  // Distinct renderings of elements that should look alike (same selector).
  const styleVariants = (selector, props = DEFAULT_STYLE_PROPS) => {
    const els = [...document.querySelectorAll(selector)].filter(isRendered);
    const variants = groupBy(els, (el) => {
      const s = getComputedStyle(el);
      return JSON.stringify(Object.fromEntries(props.map((prop) => [prop, s[prop]])));
    });
    return Object.entries(variants).map(([key, members]) => ({
      style: JSON.parse(key),
      count: members.length,
      examples: members.slice(0, 3).map(describe),
    }));
  };

  // Layout shifts so far (Chromium only). Returns null where unsupported.
  const layoutShifts = () => {
    const supported = typeof PerformanceObserver !== 'undefined'
      && (PerformanceObserver.supportedEntryTypes || []).includes('layout-shift');
    if (!supported) return null;
    const entries = performance.getEntriesByType('layout-shift')
      .filter((entry) => !entry.hadRecentInput);
    return {
      total: Number(entries.reduce((sum, entry) => sum + entry.value, 0).toFixed(4)),
      shifts: entries.map((entry) => ({
        value: Number(entry.value.toFixed(4)),
        at: Math.round(entry.startTime),
        sources: (entry.sources || []).map((source) => (source.node && source.node.nodeType === 1 ? describe(source.node) : 'text or removed node')),
      })),
    };
  };

  // Wait for web fonts and a quiet frame before measuring.
  const settle = async (ms = 300) => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, ms));
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const conditions = { fontsLoaded: document.fonts ? document.fonts.status : 'unknown', viewport: `${innerWidth}x${innerHeight}`, devicePixelRatio };
    return innerWidth ? conditions : { ...conditions, warning: 'viewport is 0 wide; show the tab before measuring' };
  };

  // One call for a first pass over a region.
  const survey = async (root, options = {}) => {
    const conditions = await settle(options.settleMs);
    return {
      conditions,
      nearMissEdges: nearMissEdges(root, options.edges),
      unevenFill: unevenFill(root, options.fill),
      clippedContent: clippedContent(root),
      overlappingText: overlappingText(root),
      horizontalOverflow: horizontalOverflow(),
      offScaleSpacing: offScaleSpacing(root, options.scale),
      layoutShifts: layoutShifts(),
    };
  };

  globalThis.visualProbes = Object.freeze({
    settle,
    survey,
    nearMissEdges,
    unevenFill,
    insetsFromParent,
    clippedContent,
    horizontalOverflow,
    overlappingText,
    offScaleSpacing,
    styleVariants,
    layoutShifts,
    describe,
  });
})();
