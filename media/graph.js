'use strict';

const nativeGraphRowHeight = 13;

function parseNativeGraph(graph) {
  return graph.split('\n').map(line => {
    const parts = line.split(/\x1b\[([0-9;]*)m/);
    return parts.flatMap((part, index) => {
      if (index % 2) return [];
      const codes = parts[index - 1]?.split(';').map(Number) ?? [];
      const color = codes.find(code => code >= 31 && code <= 36);
      const palette = color === undefined ? -1 : color - 31 + (codes.includes(1) ? 6 : 0);
      return Array.from(part, glyph => ({ glyph, color: palette }));
    });
  });
}

function nativeDiagonals(row) {
  const segments = new Map();
  const horizontal = new Set();
  const commitLine = row?.some(({ glyph }) => glyph === '*');
  row?.forEach(({ glyph, color }, column) => {
    if (glyph !== '/' && glyph !== '\\') return;
    const direction = glyph === '/' ? -1 : 1;
    // On the commit line, Git prints a shifting lane in the commit's column grid.
    // Its slash is anchored on one side at that column, rather than centered between columns.
    const startsOnCommit = commitLine && direction > 0;
    const endsOnCommit = commitLine && direction < 0;
    const start = startsOnCommit ? column : column - direction;
    let end = endsOnCommit ? column : column + direction;
    if (direction < 0) {
      // Git uses a run of underscores before a slash for a longer crossing.
      for (let cursor = column - 2; row[cursor]?.glyph === '_' && row[cursor].color === color; cursor -= 2) {
        horizontal.add(cursor);
        end = cursor - 1;
      }
    }
    segments.set(column, { color, column, direction, start, end, startsOnCommit, endsOnCommit });
  });
  return { segments, horizontal };
}

function alignCommitSlashes(current, previous) {
  for (const segment of current.segments.values()) {
    if (!segment.endsOnCommit) continue;
    const incoming = previous?.segments.get(segment.column + 1);
    // A collapse can already have brought this lane to the slash's column above the commit.
    if (incoming?.end === segment.column && incoming.color === segment.color) {
      segment.start = segment.column;
    }
  }
}

function graphDiagonals(rows, previous) {
  return rows.map(row => {
    const diagonals = nativeDiagonals(row);
    alignCommitSlashes(diagonals, previous);
    previous = diagonals;
    return diagonals;
  });
}

function linkNativeDiagonals(diagonals) {
  for (let index = 0; index + 1 < diagonals.length; index++) {
    const following = diagonals[index + 1].segments;
    for (const segment of diagonals[index].segments.values()) {
      const { end, direction, color, startsOnCommit } = segment;
      const candidates = startsOnCommit ? [end, end + direction] : [end + direction, end];
      const continuation = candidates.map(column => following.get(column)).find(candidate =>
        candidate && !candidate.previous && candidate.color === color && candidate.direction === direction);
      if (!continuation) continue;
      // A collapse can advance by one ASCII column or skip across an occupied lane.
      const joint = startsOnCommit ? end : (end + continuation.start) / 2;
      segment.end = continuation.start = joint;
      segment.next = continuation;
      continuation.previous = segment;
    }
  }
}

function createGraphPainter() {
  const firstParents = new Map();
  let incoming = [];
  let previousDiagonals;
  let previousCommit;
  let previousCommitPaint;
  let started = false;
  const sideColors = [1, 2, 3];
  let nextSide = 0;
  return (commit, rows) => {
    const diagonals = graphDiagonals(rows, previousDiagonals);
    linkNativeDiagonals(diagonals);
    previousDiagonals = diagonals.at(-1);
    return rows.map((row, index) => {
      const painted = [];
      const outgoing = [];
      const candidates = new Map();
      for (const lane of incoming) {
        if (!candidates.has(lane.end)) candidates.set(lane.end, []);
        candidates.get(lane.end).push(lane);
      }
      const previousNode = incoming.find(lane => lane.glyph === '*');
      const child = index === 0 ? previousCommit : commit;
      const continuesNode = previousNode && child?.parents.length > 0;
      let continuedFirst = false;
      function sideColor() {
        const used = new Set([...incoming, ...outgoing].map(lane => lane.paint));
        for (let offset = 0; offset < sideColors.length; offset++) {
          const position = (nextSide + offset) % sideColors.length;
          if (used.has(sideColors[position])) continue;
          nextSide = (position + 1) % sideColors.length;
          return sideColors[position];
        }
        const color = sideColors[nextSide];
        nextSide = (nextSide + 1) % sideColors.length;
        return color;
      }
      row.forEach(({ glyph, color }, column) => {
        if (glyph === ' ') return;
        const diagonal = diagonals[index].segments.get(column);
        const start = diagonal?.start ?? column;
        const end = diagonal?.end ?? column;
        const available = (candidates.get(start) ?? []).filter(lane => lane.glyph !== '*');
        const byColor = available.find(lane => lane.color === color);
        let paint;
        if (glyph === '*') {
          const claimed = firstParents.get(commit.hash);
          const recent = previousCommit?.parents[0] === commit.hash ? previousCommitPaint : undefined;
          const preferred = claimed === 0 ? claimed : recent ?? claimed;
          if (previousNode?.end === column && child?.parents.includes(commit.hash)) available.push(previousNode);
          // Keep an incoming stroke through the node. A parent claim only decides between strokes
          // that really arrive there, or supplies a color when the incoming stroke is not visible.
          paint = available.find(lane => lane.paint === preferred)?.paint ?? available[0]?.paint ??
            preferred ?? (started ? sideColor() : 0);
          firstParents.delete(commit.hash);
          const parent = commit.parents[0];
          if (parent && (paint === 0 || !firstParents.has(parent))) firstParents.set(parent, paint);
          previousCommit = commit;
          previousCommitPaint = paint;
          started = true;
        } else if (glyph === '|' || diagonal) {
          if (diagonal?.previous) {
            paint = diagonal.previous.paint;
          } else if (continuesNode && !continuedFirst && previousNode.end === start) {
            paint = previousNode.paint;
            continuedFirst = true;
          } else {
            const target = diagonal && row[end]?.glyph === '|' && row[end].color === color
              ? candidates.get(end)?.find(lane => lane.glyph !== '*' && lane.color === color)
              : undefined;
            paint = byColor?.paint ?? available[0]?.paint ??
              target?.paint ??
              incoming.find(lane => lane.glyph !== '*' && lane.color === color && Math.abs(lane.end - start) <= 1)?.paint ??
              sideColor();
          }
        } else {
          paint = outgoing.find(lane => lane.glyph === '*' || lane.color === color)?.paint ??
            incoming.find(lane => lane.color === color)?.paint ?? -1;
        }
        painted[column] = paint;
        if (diagonal) diagonal.paint = paint;
        if (glyph === '|' || glyph === '*' || glyph === '.' || diagonal) outgoing.push({ end, color, glyph, paint });
      });
      incoming = outgoing;
      return painted;
    });
  };
}

function nativeGraphGeometry(rows, previous, next, joinsPrevious, joinsNext, scales = [1, 1, 1], paints) {
  const columnWidth = 7.5;
  const rowHeight = nativeGraphRowHeight;
  const paths = new Map();
  const dots = [];
  function path(color, segment) {
    if (!paths.has(color)) paths.set(color, []);
    paths.get(color).push(segment);
  }
  const previousDiagonals = nativeDiagonals(previous);
  const diagonals = graphDiagonals(rows, previousDiagonals);
  const nextDiagonals = nativeDiagonals(next);
  alignCommitSlashes(nextDiagonals, diagonals.at(-1));
  const [previousScale, scale, nextScale] = scales;
  for (const segment of diagonals[0].segments.values()) {
    const incoming = [...previousDiagonals.segments.values()].find(candidate =>
      candidate.end === segment.start && candidate.color === segment.color && candidate.direction === segment.direction);
    segment.entryTangent = tangent(incoming, segment, previousScale, scale) * scale;
  }
  for (const segment of diagonals.at(-1).segments.values()) {
    const outgoing = [...nextDiagonals.segments.values()].find(candidate =>
      candidate.start === segment.end && candidate.color === segment.color && candidate.direction === segment.direction);
    segment.exitTangent = tangent(segment, outgoing, scale, nextScale) * scale;
  }
  linkNativeDiagonals(diagonals);
  function contact(row, diagonals, column, incoming, joinsCommit, paint, preferred) {
    const straight = row?.[column];
    const isVertical = straight?.glyph === '|' || (joinsCommit && straight?.glyph === '*');
    const vertical = isVertical ? paint?.[column] ?? straight.color : undefined;
    if (vertical !== undefined && (preferred === undefined || vertical === preferred)) return vertical;
    let diagonal;
    for (const segment of diagonals.segments.values()) {
      if ((incoming ? segment.end : segment.start) !== column) continue;
      const color = paint?.[segment.column] ?? segment.color;
      if (color === preferred) return color;
      diagonal ??= color;
    }
    return vertical ?? diagonal ?? (incoming && straight?.glyph === '.' ? paint?.[column] ?? straight.color : undefined);
  }
  const xAt = column => (column + 1) * columnWidth;
  function tangent(first, second, firstScale = 1, secondScale = 1) {
    if (!first || !second) return 0;
    const a = (first.end - first.start) / firstScale;
    const b = (second.end - second.start) / secondScale;
    return a * b > 0 ? 2 * a * b / (a + b) * columnWidth / 3 : 0;
  }
  function diagonalCurve(segment, top) {
    const start = xAt(segment.start);
    const next = segment.next;
    // A single cubic passes through the shared midpoint without changing the original anchors.
    if (next && !next.next && !segment.entryTangent && !next.exitTangent &&
      segment.end - segment.start === next.end - next.start) {
      const end = xAt(next.end);
      const height = 2 * rowHeight;
      const handle = Math.round(height / 3 * 1000) / 1000;
      return `M${start} ${top}C${start} ${top + handle} ${end} ${top + height - handle} ${end} ${top + height}`;
    }
    let curve = `M${start} ${top}`;
    let y = top;
    const handle = Math.round(rowHeight / 3 * 1000) / 1000;
    for (let part = segment; part; part = part.next) {
      const before = xAt(part.start) + (part.entryTangent ?? tangent(part.previous, part));
      const after = xAt(part.end) - (part.exitTangent ?? tangent(part, part.next));
      const controlY = y + handle;
      y += rowHeight;
      curve += `C${before} ${controlY} ${after} ${y - handle} ${xAt(part.end)} ${y}`;
    }
    return curve;
  }
  rows.forEach((row, index) => {
    const top = index * rowHeight;
    const mid = top + rowHeight / 2;
    const bottom = top + rowHeight;
    row.forEach(({ glyph, color: nativeColor }, column) => {
      const color = paints?.rows[index]?.[column] ?? nativeColor;
      const x = xAt(column);
      const half = columnWidth / 2;
      switch (glyph) {
        case '|':
          path(color, `M${x} ${top}V${bottom}`);
          break;
        case '/':
        case '\\': {
          const segment = diagonals[index].segments.get(column);
          if (!segment.previous) path(color, diagonalCurve(segment, top));
          break;
        }
        case '_':
          if (!diagonals[index].horizontal.has(column)) {
            path(color, `M${x - columnWidth} ${bottom}H${x + columnWidth}`);
          }
          break;
        case '-':
          path(color, `M${x - half} ${mid}H${x + half}`);
          break;
        case '.':
          path(color, `M${x - half} ${mid}Q${x} ${mid} ${x} ${bottom}`);
          break;
        case '*': {
          const assigned = paints?.rows[index]?.[column];
          const above = contact(rows[index - 1] ?? previous, diagonals[index - 1] ?? previousDiagonals,
            column, true, joinsPrevious, paints?.rows[index - 1] ?? paints?.previous, assigned);
          const below = contact(rows[index + 1] ?? next, diagonals[index + 1] ?? nextDiagonals,
            column, false, joinsNext, paints?.rows[index + 1] ?? paints?.next, assigned);
          if (above !== undefined) path(above, `M${x} ${top}V${mid}`);
          if (below !== undefined) path(below, `M${x} ${mid}V${bottom}`);
          if (row[column + 1]?.glyph === '-') {
            path(paints?.rows[index]?.[column + 1] ?? row[column + 1].color, `M${x} ${mid}H${x + half}`);
          }
          const dotColor = assigned ?? (above >= 0 ? above : below ?? -1);
          dots.push({ x, y: mid, color: dotColor });
          break;
        }
      }
    });
  });
  return {
    width: (Math.max(...rows.map(row => row.length)) + 2) * columnWidth,
    height: rows.length * rowHeight,
    paths,
    dots,
  };
}

function enableColumnResize(table, vscode) {
  const headers = Array.from(table.tHead.rows[0].cells);
  const columns = table.querySelectorAll('col');
  const sizes = [
    { key: 'graph', width: 100, min: 52 },
    { key: 'message', width: null, min: 100 },
    { key: 'author', width: 70, min: 70 },
    { key: 'time', width: 150, min: 125 },
    { key: 'hash', width: 90, min: 68 },
  ];
  const messageIndex = sizes.findIndex(({ key }) => key === 'message');
  const saved = vscode.getState()?.columnWidths;
  const savedByColumn = Array.isArray(saved)
    ? { graph: saved[0], message: saved[1], author: saved[2], time: saved[3], hash: saved[4] }
    : saved;
  const overrides = sizes.map(({ key, min }) => {
    const width = savedByColumn?.[key];
    return Number.isFinite(width) && width > 0 ? Math.max(min, width) : null;
  });

  function applyWidths() {
    const widths = sizes.map(({ width }, index) => overrides[index] ?? width);
    let total = 1;
    columns.forEach((column, index) => {
      const width = widths[index];
      column.style.width = width === null ? '' : `${width}px`;
      total += width ?? sizes[index].min;
    });
    const tableWidth = `${total}px`;
    table.style.minWidth = tableWidth;
    table.style.width = widths.includes(null) ? '' : tableWidth;
  }

  headers.forEach((header, index) => {
    const { width: defaultWidth, min } = sizes[index];
    const handle = document.createElement('span');
    handle.className = 'column-resize';
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', `Resize ${header.textContent.trim()} column`);
    header.append(handle);
    let drag;

    const currentWidth = () => Math.round(header.getBoundingClientRect().width);
    function announceWidth(width = currentWidth()) {
      handle.setAttribute('aria-valuemin', String(min));
      handle.setAttribute('aria-valuenow', String(width));
    }
    function resize(width) {
      const resized = Math.max(min, Math.round(width));
      if (overrides[messageIndex] === null) {
        if (resized === currentWidth()) return;
        if (index !== messageIndex) {
          // Keep the current message width when switching from fill to fixed table width.
          overrides[messageIndex] = Math.round(headers[messageIndex].getBoundingClientRect().width);
        }
      }
      overrides[index] = resized === defaultWidth ? null : resized;
      applyWidths();
      announceWidth(resized);
    }
    function saveWidths() {
      const columnWidths = Object.fromEntries(sizes.map(({ key }, index) => [key, overrides[index]]));
      vscode.setState({ ...vscode.getState(), columnWidths });
    }

    handle.addEventListener('focus', () => announceWidth());
    handle.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      drag = { id: event.pointerId, x: event.clientX, width: currentWidth() };
      handle.setPointerCapture(event.pointerId);
      table.classList.add('resizing');
    });
    handle.addEventListener('pointermove', event => {
      if (drag?.id === event.pointerId) {
        const delta = event.clientX - drag.x;
        if (delta || drag.changed) {
          resize(drag.width + delta);
          drag.changed = true;
        }
      }
    });
    handle.addEventListener('lostpointercapture', () => {
      if (drag?.changed) saveWidths();
      drag = undefined;
      table.classList.remove('resizing');
    });
    handle.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      resize(currentWidth() + (event.key === 'ArrowLeft' ? -12 : 12));
      saveWidths();
    });
  });

  applyWidths();
}

function nextDiffSelection(hashes, hash, compare) {
  if (!compare) return hashes.length === 1 && hashes[0] === hash ? [] : [hash];
  if (hashes.includes(hash)) return hashes.filter(selected => selected !== hash);
  return hashes.length ? [hashes[0], hash] : [hash];
}

function setupCommitAction(vscode) {
  const dialog = document.getElementById('commit-action');
  const form = dialog.querySelector('form');
  const fields = form.querySelector('fieldset');
  const nameField = document.getElementById('commit-action-name-field');
  const tagFields = document.getElementById('commit-action-tag-fields');
  const messageField = document.getElementById('commit-action-message-field');
  const checkoutFields = document.getElementById('commit-action-checkout-fields');
  const parentField = document.getElementById('commit-action-parent-field');
  const description = document.getElementById('commit-action-description');
  const error = document.getElementById('commit-action-error');
  const { name, tagType, tagMessage, merge, submodules, mainline } = form.elements;
  const apply = form.querySelector('[value="apply"]');
  const checkout = form.querySelector('[value="checkout"]');
  const cancel = form.querySelector('[value="cancel"]');
  const actions = {
    branch: { title: 'Create Branch', button: 'Create' },
    tag: { title: 'Add Tag' },
    checkout: { title: 'Checkout', description: 'Leave the branch name blank to check out this commit in detached HEAD mode.' },
    revert: { title: 'Revert', description: 'Create a commit that reverses these changes on the current HEAD.' },
    cherryPick: { title: 'Cherry-pick', description: 'Apply these changes as a new commit on the current HEAD.' },
  };
  let request;

  function setRunning(running) {
    fields.disabled = apply.disabled = checkout.disabled = cancel.disabled = running;
  }

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  function updateTagMessage() {
    const visible = !tagFields.hidden && tagType.value !== 'lightweight';
    messageField.hidden = !visible;
    tagMessage.required = visible;
  }

  function dismiss() {
    const cancelled = request;
    request = undefined;
    dialog.close();
    vscode.postMessage({ type: 'cancelCommitAction', request: cancelled });
  }

  for (const option of tagType) option.addEventListener('change', updateTagMessage);
  cancel.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!cancel.disabled) dismiss();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (request === undefined || apply.disabled) return;
    showError('');
    setRunning(true);
    vscode.postMessage({
      type: 'submitCommitAction', request,
      options: {
        name: name.value, tagType: tagType.value, tagMessage: tagMessage.value,
        merge: merge.checked, submodules: submodules.checked, mainline: Number(mainline.value),
        checkout: event.submitter === checkout,
      },
    });
  });

  return data => {
    if (data.type === 'showCommitAction') {
      const { title, button, description: detail } = actions[data.action];
      const { action, commit } = data;
      request = data.request;
      form.reset();
      setRunning(false);
      showError('');
      document.getElementById('commit-action-title').textContent = title;
      const target = document.getElementById('commit-action-target');
      target.textContent = `${commit.shortHash} · ${commit.subject || '(No commit message)'}`;
      target.title = target.textContent;
      description.textContent = detail ?? '';
      description.hidden = !detail;
      nameField.hidden = !['branch', 'tag', 'checkout'].includes(action);
      nameField.firstElementChild.textContent = action === 'checkout' ? 'New branch name (optional)' : 'Name';
      name.required = action === 'branch' || action === 'tag';
      tagFields.hidden = action !== 'tag';
      updateTagMessage();
      checkoutFields.hidden = action !== 'checkout';
      checkout.hidden = action !== 'branch';
      apply.textContent = button ?? title;
      const chooseParent = (action === 'revert' || action === 'cherryPick') && commit.parents.length > 1;
      parentField.hidden = !chooseParent;
      mainline.required = chooseParent;
      mainline.replaceChildren();
      if (chooseParent) {
        mainline.append(new Option('Select a parent', '', true, true));
        commit.parents.forEach((parent, index) => {
          mainline.append(new Option(`Parent ${index + 1} · ${parent.slice(0, 8)}`, String(index + 1)));
        });
      }
      if (!dialog.open) dialog.showModal();
      if (!nameField.hidden) name.focus();
      else if (chooseParent) mainline.focus();
      else cancel.focus();
    } else if (request === data.request) {
      if (data.type === 'closeCommitAction') {
        request = undefined;
        dialog.close();
      } else {
        setRunning(false);
        showError(data.message);
      }
    }
  };
}

function startWebview() {
  const vscode = acquireVsCodeApi();
  const handleCommitAction = setupCommitAction(vscode);
  const graphScroll = document.getElementById('graph-scroll');
  const searchInput = document.getElementById('commit-search');
  const firstParent = document.getElementById('first-parent');
  const searchStatus = document.getElementById('search-status');
  const scope = document.getElementById('scope');
  const status = document.getElementById('status');
  const history = document.getElementById('history');
  const table = document.getElementById('commit-table');
  const tbody = document.getElementById('commits');
  const pagination = document.getElementById('pagination');
  const pageLoading = document.getElementById('page-loading');
  const tagTooltip = document.getElementById('tag-tooltip');
  const all = document.getElementById('all');
  const refresh = document.getElementById('refresh');
  enableColumnResize(table, vscode);
  let selection;
  let revealAnimations = [];
  let diffHashes = [];
  let rows = new Map();
  let renderedCommits = [];
  let graphPaints = [];
  let paintGraph = createGraphPainter();
  let renderedHistory;
  let renderedRefsKey;
  let labels;
  let nextPage;
  let tooltipTarget;
  let historyPage;
  let searchTimer;
  let searchRequest = 0;
  let searchPending = false;
  let lastMatch;
  let searchAfter;
  let commitContext;

  const message = type => vscode.postMessage({ type });
  firstParent.addEventListener('change', () => {
    historyPage = undefined;
    lastMatch = undefined;
    resetSearch();
    vscode.postMessage({ type: 'firstParent', checked: firstParent.checked, commitContext });
  });
  all.addEventListener('click', () => message('all'));
  refresh.addEventListener('click', () => message('refresh'));
  searchInput.addEventListener('input', event => {
    if (!event.isComposing) searchFromFirst();
  });
  searchInput.addEventListener('compositionend', searchFromFirst);
  searchInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
    event.preventDefault();
    if (!searchPending || !lastMatch) scheduleSearch(lastMatch, 0);
  });
  graphScroll.addEventListener('scroll', hideTagTooltip, { passive: true });
  window.addEventListener('resize', hideTagTooltip);

  function resetSearch() {
    clearTimeout(searchTimer);
    searchRequest++;
    searchPending = false;
    searchAfter = undefined;
    searchStatus.textContent = '';
  }

  function searchFromFirst() {
    lastMatch = undefined;
    scheduleSearch();
  }

  function scheduleSearch(after, delay = 180) {
    resetSearch();
    message('cancelSearch');
    const query = searchInput.value.trim();
    if (!query) return;
    searchPending = true;
    searchAfter = after;
    searchStatus.textContent = 'Searching...';
    if (historyPage === undefined) return;
    const page = historyPage;
    const request = searchRequest;
    searchTimer = setTimeout(() => {
      if (page === historyPage && request === searchRequest) {
        vscode.postMessage({ type: 'search', query, request, page, after });
      }
    }, delay);
  }

  function hideTagTooltip() {
    tagTooltip.hidden = true;
    tooltipTarget = undefined;
  }

  function resetDiffSelection() {
    if (diffHashes.includes(selection)) setSelected(undefined);
    setDiffHashes([]);
  }

  function closeDiff(closeFileDiff = false) {
    if (!diffHashes.length) return;
    resetDiffSelection();
    vscode.postMessage({ type: 'cancelDiff', closeFileDiff });
  }

  function toggleDiff(commit, compare) {
    const hashes = nextDiffSelection(diffHashes, commit.hash, compare);
    if (!hashes.length) {
      closeDiff(true);
      return;
    }
    setDiffHashes(hashes);
    setSelected(hashes.at(-1));
    const [hash, compareWith] = hashes;
    vscode.postMessage({ type: 'previewDiff', hash, compareWith });
  }

  function setDiffHashes(hashes) {
    for (const hash of diffHashes) rows.get(hash)?.classList.remove('diff-selected');
    diffHashes = hashes;
    for (const hash of hashes) rows.get(hash)?.classList.add('diff-selected');
  }

  function addTagTooltip(label, ref, commitDate) {
    label.tabIndex = 0;
    label.setAttribute('aria-describedby', tagTooltip.id);
    const author = ref.tagger || '—';
    const publishDate = ref.taggerDate || commitDate;
    const publish = publishDate ? formatCommitTime(publishDate, '') : '—';
    function show() {
      const gap = 8;
      const { left, top, bottom } = label.getBoundingClientRect();
      tooltipTarget = label;
      tagTooltip.textContent = `author: ${author}\npublish: ${publish}`;
      tagTooltip.hidden = false;
      const { offsetWidth, offsetHeight } = tagTooltip;
      const { clientWidth, clientHeight } = document.documentElement;
      const below = bottom + gap;
      const y = below + offsetHeight <= clientHeight - gap ? below : top - offsetHeight - gap;
      tagTooltip.style.left = `${Math.max(gap, Math.min(left, clientWidth - offsetWidth - gap))}px`;
      tagTooltip.style.top = `${Math.max(gap, y)}px`;
    }
    function hide() {
      if (tooltipTarget === label) hideTagTooltip();
    }
    label.addEventListener('mouseenter', show);
    label.addEventListener('mouseleave', hide);
    label.addEventListener('focus', show);
    label.addEventListener('blur', hide);
    label.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  }

  const bottomObserver = new IntersectionObserver(entries => {
    if (nextPage === undefined || !entries.some(entry => entry.isIntersecting)) return;
    const page = nextPage;
    nextPage = undefined;
    bottomObserver.disconnect();
    pageLoading.hidden = false;
    vscode.postMessage({ type: 'more', page });
  }, { root: graphScroll, rootMargin: '0px 0px 180px 0px' });

  function svgElement(name, attributes) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  }

  function formatCommitTime(value, dateSeparator = '-') {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    const year = String(date.getFullYear()).padStart(4, '0');
    const twoDigits = number => String(number).padStart(2, '0');
    const day = [year, twoDigits(date.getMonth() + 1), twoDigits(date.getDate())].join(dateSeparator);
    return `${day} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  }

  const parsedGraphs = new WeakMap();
  function graphRows(commit) {
    if (!commit) return [];
    if (!parsedGraphs.has(commit)) parsedGraphs.set(commit, parseNativeGraph(commit.graph));
    return parsedGraphs.get(commit);
  }

  function drawGraph(cell, commits, index, scales) {
    const commit = commits[index];
    const previous = commits[index - 1];
    const next = commits[index + 1];
    const { width, height, paths, dots } = nativeGraphGeometry(
      graphRows(commit), graphRows(previous).at(-1), graphRows(next)[0],
      previous?.parents.includes(commit.hash), next && commit.parents.includes(next.hash), scales,
      { rows: graphPaints[index], previous: graphPaints[index - 1]?.at(-1), next: graphPaints[index + 1]?.[0] },
    );
    const plot = document.createElement('div');
    plot.className = 'native-graph-plot';
    plot.setAttribute('aria-hidden', 'true');
    const svg = svgElement('svg', {
      class: 'native-graph', width, viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none',
    });
    for (const [color, segments] of paths) {
      svg.append(svgElement('path', {
        d: segments.join(' '),
        class: color < 0 ? 'native-graph-line' : `native-graph-line native-graph-color-${color}`,
      }));
    }
    plot.append(svg);
    for (const { x, y, color } of dots) {
      const dot = document.createElement('span');
      dot.className = 'native-graph-dot';
      if (commit.parents.length > 1) dot.classList.add('native-graph-dot-merge');
      if (color >= 0) dot.classList.add(`native-graph-color-${color}`);
      dot.style.left = `${x}px`;
      dot.style.top = `${y / height * 100}%`;
      plot.append(dot);
    }
    cell.querySelector('.native-graph-plot')?.remove();
    cell.append(plot);
  }

  const graphCellIndexes = new WeakMap();
  const graphObserver = new ResizeObserver(entries => {
    const indexes = new Set();
    const commits = renderedCommits;
    const cellAt = index => rows.get(commits[index]?.hash)?.cells[0];
    for (const { target } of entries) {
      const index = graphCellIndexes.get(target);
      if (cellAt(index) !== target) continue;
      // A height change alters the slope on both sides of the two adjacent seams.
      indexes.add(index - 1).add(index).add(index + 1);
    }
    const scales = new Map();
    function scaleAt(index) {
      if (!scales.has(index)) {
        const cell = cellAt(index);
        const height = graphRows(commits[index]).length * nativeGraphRowHeight;
        scales.set(index, cell && height ? cell.getBoundingClientRect().height / height || 1 : 1);
      }
      return scales.get(index);
    }
    const updates = [...indexes].filter(index => cellAt(index)).map(index => ({
      index, cell: cellAt(index), scales: [scaleAt(index - 1), scaleAt(index), scaleAt(index + 1)],
    }));
    for (const { index, cell, scales } of updates) {
      drawGraph(cell, commits, index, scales);
    }
  });

  function setSelected(hash) {
    const previous = rows.get(selection);
    previous?.removeAttribute('aria-current');
    previous?.classList.remove('selected');
    selection = hash;
    const row = rows.get(hash);
    row?.setAttribute('aria-current', 'true');
    row?.classList.add('selected');
  }

  function revealCommit(hash, flash = false) {
    const row = rows.get(hash);
    if (!row) return;
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    for (const animation of revealAnimations) animation.cancel();
    revealAnimations = [];
    if (!flash || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const backgroundColor = 'var(--vscode-editor-findMatchHighlightBackground, var(--vscode-list-hoverBackground))';
    revealAnimations = Array.from(row.cells, cell => cell.animate([
      { offset: 0.2, backgroundColor },
      { offset: 0.55, backgroundColor },
    ], { duration: 420, iterations: 2 }));
  }

  function render(data) {
    const append = data.offset !== undefined;
    const refsKey = append ? renderedRefsKey : JSON.stringify(data.refs);
    const reuseRows = append ||
      (!data.resetScroll && refsKey === renderedRefsKey && renderedCommits.length <= data.commits.length &&
        renderedCommits.every(({ hash, graph }, index) => {
          const next = data.commits[index];
          return hash === next.hash && graph === next.graph;
        }));
    const start = reuseRows ? renderedCommits.length : 0;
    if (append) {
      for (const commit of data.commits) renderedCommits.push(commit);
    } else {
      renderedCommits = data.commits;
      renderedHistory = data;
      renderedRefsKey = refsKey;
    }
    const commits = renderedCommits;
    if (data.resetScroll || (!append && diffHashes.some(hash => !commits.some(commit => commit.hash === hash)))) closeDiff();
    if (data.resetScroll) {
      graphScroll.scrollTo(0, 0);
      selection = undefined;
    }
    if (!reuseRows) {
      hideTagTooltip();
      graphObserver.disconnect();
      rows = new Map();
      graphPaints = [];
      paintGraph = createGraphPainter();
      labels = new Map();
      for (const ref of renderedHistory.refs) {
        if (!ref.hash) continue;
        if (!labels.has(ref.hash)) labels.set(ref.hash, []);
        labels.get(ref.hash).push(ref);
      }
    }
    const added = commits.slice(start);
    const contents = document.createDocumentFragment();
    added.forEach((commit, offset) => {
      const index = start + offset;
      graphPaints[index] = paintGraph(commit, graphRows(commit));
      const refs = labels.get(commit.hash);
      const row = document.createElement('tr');
      if (refs) row.classList.add('has-refs');
      const graph = row.insertCell();
      graph.className = 'lane';
      graph.style.setProperty('--native-graph-height', `${graphRows(commit).length * nativeGraphRowHeight}px`);
      graphCellIndexes.set(graph, index);
      graphObserver.observe(graph);
      const number = document.createElement('span');
      number.className = 'row-number';
      number.textContent = String(index + 1);
      graph.addEventListener('click', event => toggleDiff(commit, event.metaKey));
      graph.append(number);
      const summary = row.insertCell();
      summary.className = 'summary';
      summary.dataset.vscodeContext = JSON.stringify({
        webviewSection: 'commit', commitContext: renderedHistory.commitContext, hash: commit.hash,
        preventDefaultContextMenuItems: true,
      });
      const message = document.createElement('span');
      message.className = 'subject';
      message.textContent = commit.subject || '(No commit message)';
      message.title = `${message.textContent}\n${commit.hash}`;
      summary.append(message);
      if (refs) {
        const decorations = document.createElement('div');
        decorations.className = 'ref-list';
        for (const ref of refs) {
          const label = document.createElement('span');
          label.className = `ref ${ref.group}`;
          if (ref.color) label.style.setProperty('--branch-color', ref.color);
          if (ref.current && ref.group === 'heads') label.classList.add('current-branch');
          label.textContent = ref.current ? `✓ ${ref.name}` : ref.name;
          if (ref.group === 'tags') addTagTooltip(label, ref, commit.date);
          else label.title = ref.fullName;
          decorations.append(label);
        }
        summary.append(decorations);
      }

      const author = row.insertCell();
      author.className = 'author';
      author.textContent = commit.author || '—';
      if (commit.author) author.title = commit.author;
      const date = row.insertCell();
      date.className = 'date';
      const time = document.createElement('time');
      time.dateTime = commit.date;
      time.textContent = formatCommitTime(commit.date);
      time.title = commit.date;
      date.append(time);
      const hash = row.insertCell();
      hash.className = 'hash';
      const shortHash = document.createElement('code');
      shortHash.textContent = commit.shortHash;
      shortHash.title = commit.hash;
      hash.append(shortHash);
      rows.set(commit.hash, row);
      contents.append(row);
    });
    if (reuseRows) tbody.append(contents);
    else tbody.replaceChildren(contents);
    scope.textContent = renderedHistory.scope ?? '';
    scope.title = renderedHistory.scope ?? '';
    all.hidden = !renderedHistory.scope;
    status.textContent = renderedHistory.warning ?? (commits.length ? '' : renderedHistory.emptyMessage);
    status.hidden = !status.textContent;
    history.hidden = !commits.length;
    pageLoading.hidden = true;
    nextPage = data.hasMore && commits.length ? data.page : undefined;
    pagination.hidden = nextPage === undefined;
    if (!reuseRows) setDiffHashes(diffHashes);
    if (data.revealHash || data.resetScroll) setSelected(data.selected);
    else if (!reuseRows) setSelected(selection);
    if (data.revealHash) revealCommit(data.revealHash, !data.selected);
    bottomObserver.disconnect();
    if (nextPage !== undefined) bottomObserver.observe(pagination);
  }

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'firstParent') {
      commitContext = data.commitContext;
      firstParent.checked = data.checked;
      firstParent.disabled = false;
      return;
    }
    if (['showCommitAction', 'closeCommitAction', 'commitActionError'].includes(data.type)) {
      handleCommitAction(data);
      return;
    }
    if (data.type === 'history' && data.firstParent !== firstParent.checked) return;
    if (data.type === 'searchResult') {
      if (data.request !== searchRequest || data.page !== historyPage) return;
      searchPending = false;
      searchStatus.textContent = data.error ?? (data.hash ? '' : 'No matching commits');
      if (!data.error) lastMatch = data.hash;
      if (data.hash) {
        setSelected(data.hash);
        revealCommit(data.hash);
      }
      return;
    }
    const loading = data.type === 'loading';
    refresh.disabled = loading;
    all.disabled = loading;
    if (loading) {
      historyPage = undefined;
      nextPage = undefined;
      bottomObserver.disconnect();
      pageLoading.hidden = !data.paging;
      if (data.resetHistory) {
        closeDiff();
        hideTagTooltip();
        history.hidden = true;
      }
      if (history.hidden) {
        status.textContent = 'Loading commit history...';
        status.hidden = false;
      }
    } else if (data.type === 'history') {
      if (data.offset !== undefined && (!renderedHistory || data.offset !== renderedCommits.length)) return;
      const newPage = data.page !== historyPage;
      historyPage = data.page;
      render(data);
      if (newPage) {
        if (data.revealHash) {
          lastMatch = undefined;
          resetSearch();
        } else if (data.resetScroll && searchInput.value.trim()) {
          searchFromFirst();
        } else if (searchPending) {
          scheduleSearch(searchAfter, 0);
        }
      }
    } else if (data.type === 'error') {
      resetSearch();
      closeDiff();
      hideTagTooltip();
      history.hidden = true;
      status.textContent = data.message;
      status.hidden = false;
    }
  });

  message('ready');
}

if (typeof acquireVsCodeApi === 'function') startWebview();
else if (typeof module !== 'undefined') module.exports = { parseNativeGraph, createGraphPainter, nativeGraphGeometry, nextDiffSelection };
