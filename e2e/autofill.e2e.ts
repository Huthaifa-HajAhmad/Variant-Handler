import { test, expect } from './fixtures/extension';

test.describe('Content Script Autofill E2E Suite', () => {
  test('injects into VariantValidator and autofills variant input', async ({ context }) => {
    // Intercept VariantValidator portal URL with mock HTML
    await context.route('https://variantvalidator.org/service/validate/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!DOCTYPE html>
<html>
<head><title>VariantValidator Mock</title></head>
<body>
  <h1>VariantValidator Service</h1>
  <form id="validateForm">
    <input type="text" id="variant_id" name="variant_id" placeholder="Variant ID" />
    <button type="submit">Validate</button>
  </form>
</body>
</html>`,
      });
    });

    const page = await context.newPage();
    await page.goto('https://variantvalidator.org/service/validate/');
    await page.waitForLoadState('domcontentloaded');

    // Find the extension service worker to dispatch AUTOFILL_VARIANT
    let [background] = context.serviceWorkers();
    if (!background) {
      background = await context.waitForEvent('serviceworker');
    }

    // Trigger autofill via Chrome Extension runtime message
    const res = await background.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: '*://variantvalidator.org/*' });
      const targetTab = tabs[0];
      if (!targetTab?.id) throw new Error('Target portal tab not found');

      return await chrome.tabs.sendMessage(targetTab.id, {
        type: 'AUTOFILL_VARIANT',
        value: 'NM_004333.6:c.1799T>A',
      });
    });

    expect(res).toEqual({ success: true });

    // Assert that the input was filled by the content script
    const variantInput = page.locator('#variant_id');
    await expect(variantInput).toHaveValue('NM_004333.6:c.1799T>A');
    await page.close();
  });

  test('injects into InterVar and fills coordinate fields', async ({ context }) => {
    // Intercept InterVar portal URL with mock form
    await context.route('https://wintervar.wglab.org/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!DOCTYPE html>
<html>
<head><title>InterVar Mock</title></head>
<body>
  <form id="intervarForm">
    <select name="build" id="build">
      <option value="hg38">hg38</option>
      <option value="hg19">hg19</option>
    </select>
    <select name="chr" id="chr">
      <option value="1">1</option>
      <option value="7">7</option>
    </select>
    <input type="text" name="pos" id="pos" />
    <input type="text" name="ref" id="ref" />
    <input type="text" name="alt" id="alt" />
    <button type="submit">Submit</button>
  </form>
</body>
</html>`,
      });
    });

    const page = await context.newPage();
    await page.goto('https://wintervar.wglab.org/');
    await page.waitForLoadState('domcontentloaded');

    let [background] = context.serviceWorkers();
    if (!background) {
      background = await context.waitForEvent('serviceworker');
    }

    const res = await background.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: '*://wintervar.wglab.org/*' });
      const targetTab = tabs[0];
      if (!targetTab?.id) throw new Error('Target InterVar tab not found');

      return await chrome.tabs.sendMessage(targetTab.id, {
        type: 'AUTOFILL_VARIANT',
        genomeBuild: 'GRCh38',
        coordinates: {
          chromosome: '7',
          position: '140753336',
          ref: 'A',
          alt: 'T',
        },
      });
    });

    expect(res).toEqual({ success: true });

    // Verify all coordinate fields and select options populated
    await expect(page.locator('select[name="build"]')).toHaveValue('hg38');
    await expect(page.locator('select[name="chr"]')).toHaveValue('7');
    await expect(page.locator('input[name="pos"]')).toHaveValue('140753336');
    await expect(page.locator('input[name="ref"]')).toHaveValue('A');
    await expect(page.locator('input[name="alt"]')).toHaveValue('T');
    await page.close();
  });

  test('injects into ClinVar /clinvar/search/ variant and gene fields without cross-contaminating inputs', async ({ context }) => {
    const escapeHtml = (val: string) =>
      val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Echo query parameters into ClinVar's multi-field search form inside a
    // collapsed drawer, mirroring live `/clinvar/search/` structure.
    await context.route('https://www.ncbi.nlm.nih.gov/clinvar/search/**', async (route) => {
      const url = new URL(route.request().url());
      const variantVal = url.searchParams.get('variant') ?? '';
      const geneVal = url.searchParams.get('gene') ?? '';
      const locationVal = url.searchParams.get('location') ?? '';
      const assemblyVal = url.searchParams.get('assembly') === 'GRCh37' ? 'GRCh37' : 'GRCh38';

      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!DOCTYPE html>
<html>
<head><title>ClinVar Search Mock</title></head>
<body>
  <div id="sidebar" class="facet-list">
    <a href="/clinvar/search/">Clear filters</a>
  </div>
  <div id="search-drawer" style="display: none;">
    <form id="clinvar-search-form" action="/clinvar/search/" method="get">
      <div class="row">
        <div>
          <label>Variant</label>
          <input type="text" name="variant" value="${escapeHtml(variantVal)}" />
        </div>
        <div>
          <label>Gene</label>
          <input type="text" name="gene" value="${escapeHtml(geneVal)}" />
        </div>
        <div>
          <label>Location</label>
          <input type="text" name="location" value="${escapeHtml(locationVal)}" />
        </div>
        <select name="assembly">
          <option value="GRCh38"${assemblyVal === 'GRCh38' ? ' selected' : ''}>GRCh38</option>
          <option value="GRCh37"${assemblyVal === 'GRCh37' ? ' selected' : ''}>GRCh37</option>
        </select>
        <button type="submit">Search</button>
      </div>
    </form>
  </div>
  <input type="search" placeholder="Filter table" />
</body>
</html>`,
      });
    });

    const page = await context.newPage();
    await page.goto(
      'https://www.ncbi.nlm.nih.gov/clinvar/search/?variant=chr19%3Ag.14157289G%3EC&gene=&location=19%3A14157289&assembly=GRCh38',
    );
    await page.waitForLoadState('domcontentloaded');

    let [background] = context.serviceWorkers();
    if (!background) {
      background = await context.waitForEvent('serviceworker');
    }

    // 1. AUTOFILL_GENE must target input[name="gene"], omit [gene], and clear variant/location
    const geneNavPromise = page.waitForURL((u) => u.searchParams.get('gene') === 'ADGRL1');
    const geneRes = await background.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: '*://www.ncbi.nlm.nih.gov/*' });
      const targetTab = tabs.find((t) => t.url?.includes('/clinvar/search/'));
      if (!targetTab?.id) throw new Error('Target ClinVar tab not found');

      return await chrome.tabs.sendMessage(targetTab.id, {
        type: 'AUTOFILL_GENE',
        value: 'ADGRL1',
        genomeBuild: 'GRCh38',
      });
    });
    expect(geneRes).toEqual({ success: true });
    await geneNavPromise;

    const afterGeneUrl = new URL(page.url());
    expect(afterGeneUrl.searchParams.get('gene')).toBe('ADGRL1');
    expect(afterGeneUrl.searchParams.get('variant')).toBe('');
    expect(afterGeneUrl.searchParams.get('location')).toBe('');
    expect(afterGeneUrl.searchParams.get('assembly')).toBe('GRCh38');
    await expect(page.locator('input[name="gene"]')).toHaveValue('ADGRL1');
    await expect(page.locator('input[name="variant"]')).toHaveValue('');

    // 2. AUTOFILL_VARIANT must target input[name="variant"], clear gene, and sync assembly
    const varNavPromise = page.waitForURL((u) => u.searchParams.get('variant') === '19-14157289-G-C');
    const varRes = await background.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: '*://www.ncbi.nlm.nih.gov/*' });
      const targetTab = tabs.find((t) => t.url?.includes('/clinvar/search/'));
      if (!targetTab?.id) throw new Error('Target ClinVar tab not found');

      return await chrome.tabs.sendMessage(targetTab.id, {
        type: 'AUTOFILL_VARIANT',
        value: '19-14157289-G-C',
        genomeBuild: 'GRCh37',
      });
    });
    expect(varRes).toEqual({ success: true });
    await varNavPromise;

    const afterVarUrl = new URL(page.url());
    expect(afterVarUrl.searchParams.get('variant')).toBe('19-14157289-G-C');
    expect(afterVarUrl.searchParams.get('gene')).toBe('');
    expect(afterVarUrl.searchParams.get('assembly')).toBe('GRCh37');
    await expect(page.locator('input[name="variant"]')).toHaveValue('19-14157289-G-C');
    await expect(page.locator('input[name="gene"]')).toHaveValue('');
    await expect(page.locator('select[name="assembly"]')).toHaveValue('GRCh37');
    await page.close();
  });
});
