// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { highlightRow, EMPTY_SENTINEL, findMatchingVariantElement } from '../content/highlight';

describe('highlightRow (Bug 1.8)', () => {
  let row: HTMLTableRowElement;

  beforeEach(() => {
    vi.useFakeTimers();
    const table = document.createElement('table');
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    tr.appendChild(td);
    table.appendChild(tr);
    document.body.appendChild(table);
    row = tr;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('highlights an element with no initial background and restores it after 4s', () => {
    row.style.backgroundColor = '';
    row.style.transition = '';

    highlightRow(row);

    expect(row.style.backgroundColor).toBe('rgb(254, 240, 138)');
    expect(row.style.outline).toBe('2px solid #eab308');
    expect(row.dataset.vhOriginalBg).toBe(EMPTY_SENTINEL);

    vi.advanceTimersByTime(4000);

    expect(row.style.backgroundColor).toBe('');
    expect(row.style.outline).toBe('');
    expect(row.dataset.vhOriginalBg).toBeUndefined();

    vi.advanceTimersByTime(300);
    expect(row.style.transition).toBe('');
    expect(row.dataset.vhOriginalTransition).toBeUndefined();
  });

  it('highlights an element with an existing background and restores it', () => {
    row.style.backgroundColor = 'rgb(0, 0, 255)';
    row.style.transition = 'all 0.5s ease';

    highlightRow(row);

    expect(row.style.backgroundColor).toBe('rgb(254, 240, 138)');
    expect(row.dataset.vhOriginalBg).toBe('rgb(0, 0, 255)');

    vi.advanceTimersByTime(4000);

    expect(row.style.backgroundColor).toBe('rgb(0, 0, 255)');
    expect(row.dataset.vhOriginalBg).toBeUndefined();

    vi.advanceTimersByTime(300);
    expect(row.style.transition).toBe('all 0.5s ease');
    expect(row.dataset.vhOriginalTransition).toBeUndefined();
  });

  it('does not capture highlight color on rapid re-calls within 4s and does not freeze highlight forever', () => {
    row.style.backgroundColor = '';

    // First call at t=0
    highlightRow(row);
    expect(row.style.backgroundColor).toBe('rgb(254, 240, 138)');
    expect(row.dataset.vhOriginalBg).toBe(EMPTY_SENTINEL);

    // Advance 1.5s
    vi.advanceTimersByTime(1500);

    // Second call at t=1500ms while still highlighted
    highlightRow(row);
    // Crucial: dataset.vhOriginalBg must NOT be captured as the yellow highlight (#fef08a / rgb(254, 240, 138))
    expect(row.dataset.vhOriginalBg).toBe(EMPTY_SENTINEL);

    // Advance to t=4000ms (2500ms since second call, 4000ms since first call)
    vi.advanceTimersByTime(2500);
    // First timer was cancelled, so highlight is still active from second call
    expect(row.style.backgroundColor).toBe('rgb(254, 240, 138)');

    // Advance 1500ms more (t=5500ms total, 4000ms since second call)
    vi.advanceTimersByTime(1500);
    // Now second timer has expired: original background (empty string) must be restored!
    expect(row.style.backgroundColor).toBe('');
    expect(row.style.outline).toBe('');
    expect(row.dataset.vhOriginalBg).toBeUndefined();
  });

  it('preserves existing non-empty background across rapid re-calls', () => {
    row.style.backgroundColor = 'rgb(128, 0, 128)';

    highlightRow(row);
    expect(row.dataset.vhOriginalBg).toBe('rgb(128, 0, 128)');

    vi.advanceTimersByTime(2000);
    highlightRow(row);
    expect(row.dataset.vhOriginalBg).toBe('rgb(128, 0, 128)');

    vi.advanceTimersByTime(4000);
    expect(row.style.backgroundColor).toBe('rgb(128, 0, 128)');
  });
});

describe('findMatchingVariantElement', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('prioritizes higher-precedence exact protein notation over earlier shorthand matches', () => {
    document.body.innerHTML = `
      <table><tbody>
        <tr><td id="short">V600E</td></tr>
        <tr><td id="full">p.Val600Glu</td></tr>
      </tbody></table>
    `;
    const matched = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matched?.id).toBe('full');
  });

  it('falls back to substring match inside a table cell when no exact match exists', () => {
    document.body.innerHTML = `
      <div>Ignored non-table div containing V600E</div>
      <table><tbody>
        <tr><td id="cell">BRAF V600E somatic</td></tr>
      </tbody></table>
    `;
    const matched = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matched?.id).toBe('cell');
  });

  it('falls back to compact td textContent when notation is split across child spans', () => {
    document.body.innerHTML = `
      <table><tbody>
        <tr><td id="split"><span>p.</span><span>Val600Glu</span></td></tr>
      </tbody></table>
    `;
    const matched = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matched?.id).toBe('split');

    document.body.innerHTML = `
      <table><tbody>
        <tr><td id="split-mid"><span>p.Val</span><span>600Glu</span></td></tr>
      </tbody></table>
    `;
    const matchedMid = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matchedMid?.id).toBe('split-mid');
  });

  it('upgrades top-priority nested <a> or <span> matches to the enclosing compact <td> consistently', () => {
    document.body.innerHTML = `
      <table><tbody>
        <tr><td id="cell"><a href="#var">p.Val600Glu</a></td></tr>
      </tbody></table>
    `;
    const matched = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matched?.id).toBe('cell');
  });

  it('matches split text inside <th> and <div> containers and lets higher-priority split matches beat earlier shorthand matches', () => {
    document.body.innerHTML = `
      <table><thead>
        <tr><th id="split-th"><span>p.</span><span>Arg408Trp</span></th></tr>
      </thead><tbody>
        <tr><td id="short">V600E</td></tr>
      </tbody></table>
      <div id="split-div"><span>p.</span><span>Val600Glu</span></div>
    `;
    expect(findMatchingVariantElement(document.body, 'p.Arg408Trp')?.id).toBe('split-th');
    expect(findMatchingVariantElement(document.body, 'p.Val600Glu')?.id).toBe('split-div');
  });

  it('skips hidden elements, form controls, and SVG style nodes so visible targets win', () => {
    document.body.innerHTML = `
      <textarea>p.Val600Glu</textarea>
      <select><option>p.Val600Glu</option></select>
      <svg><style>p.Val600Glu</style></svg>
      <table><tbody>
        <tr><td id="hidden-attr" hidden>p.Val600Glu</td></tr>
        <tr><td id="hidden-aria" aria-hidden="true">p.Val600Glu</td></tr>
        <tr style="display: none"><td id="hidden-display">p.Val600Glu</td></tr>
        <tr><td style="visibility: hidden" id="hidden-vis">p.Val600Glu</td></tr>
        <tr><td id="visible">p.Val600Glu</td></tr>
      </tbody></table>
    `;
    const matched = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(matched?.id).toBe('visible');
  });

  it('scans a 2,000-row table via single-pass TreeWalker without calling querySelectorAll or getElementsByTagName', () => {
    let rowsHtml = '';
    for (let i = 0; i < 2000; i++) {
      rowsHtml += `<tr><td><div><span>chr7:14075${1000 + i} A&gt;G</span></div></td><td><span>c.${100 + i}A&gt;G</span></td><td id="hit-${i}"><div><a href="#">p.Ala${100 + i}Thr</a></div></td><td><span>0.00012</span></td></tr>`;
    }
    document.body.innerHTML = `<div id="app"><table><tbody>${rowsHtml}</tbody></table></div>`;

    const qsaSpy = vi.spyOn(document.body, 'querySelectorAll');
    const getByTagSpy = vi.spyOn(document.body, 'getElementsByTagName');

    expect(findMatchingVariantElement(document.body, 'p.Val600Glu')).toBeNull();
    expect(findMatchingVariantElement(document.body, 'p.Ala2099Thr')?.id).toBe('hit-1999');
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(getByTagSpy).not.toHaveBeenCalled();
  });
});
