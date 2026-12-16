/**
 * ClinVar & NCBI form autofill helpers.
 *
 * ClinVar's search page uses a multi-field Django GET form containing sibling
 * `variant`, `gene`, `location`, and `assembly` controls inside shared row
 * containers (and inside a collapsible drawer on `/clinvar/search/`).
 * Keeping these helpers in an isolated module ensures targeted field lookup,
 * sibling-field clearing, and unit-testability outside the content script.
 */

export interface ClinVarFormInputs {
  variant?: HTMLInputElement;
  gene?: HTMLInputElement;
  location?: HTMLInputElement;
  term?: HTMLInputElement;
}

export interface ClinVarMultiFieldValues {
  variant?: string;
  gene?: string;
  location?: string;
}

export interface NcbiAutofillOptions {
  mode: 'variant' | 'gene';
  value: string;
  genomeBuild?: string;
  clinvarFields?: ClinVarMultiFieldValues;
  doc?: Document;
  pathname?: string;
  origin?: string;
}

export interface NcbiAutofillResult {
  handled: boolean;
  success: boolean;
  submitForm?: HTMLFormElement | null;
  navigateUrl?: string;
}

function isUsableTextInput(el: Element | null): el is HTMLInputElement {
  if (!el || el.tagName.toUpperCase() !== 'INPUT') return false;
  const input = el as HTMLInputElement;
  if (input.disabled) return false;
  const type = (input.getAttribute('type') || 'text').toLowerCase();
  if (!['', 'text', 'search', 'url'].includes(type)) return false;
  const haystack = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase();
  return !/password|login|sign-?in|email|newsletter|subscri|csrf/.test(haystack);
}

function isProbablyVisible(el: HTMLElement): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hasAttribute('hidden') || cur.style?.display === 'none' || cur.style?.visibility === 'hidden') {
      return false;
    }
    cur = cur.parentElement;
  }
  return true;
}

function pickBestCandidate(candidates: Element[]): HTMLInputElement | undefined {
  const usable = candidates.filter(isUsableTextInput);
  if (usable.length === 0) return undefined;
  return usable.find(isProbablyVisible) ?? usable[0];
}

function pickBySelectors(doc: Document, selectors: string[]): HTMLInputElement | undefined {
  const collected: Element[] = [];
  for (const selector of selectors) {
    collected.push(...Array.from(doc.querySelectorAll(selector)));
  }
  return pickBestCandidate(collected);
}

function findAssociatedSingleInput(
  labelEl: HTMLElement,
  doc: Document,
  claimed: Set<HTMLInputElement>,
): HTMLInputElement | undefined {
  if (labelEl.tagName.toUpperCase() === 'LABEL') {
    const forId = labelEl.getAttribute('for');
    if (forId) {
      const target = doc.getElementById(forId);
      if (isUsableTextInput(target) && !claimed.has(target)) {
        return target;
      }
    }
  }

  const nestedInputs = Array.from(labelEl.querySelectorAll('input')).filter(isUsableTextInput);
  if (nestedInputs.length === 1 && !claimed.has(nestedInputs[0])) {
    return nestedInputs[0];
  }

  const nextEl = labelEl.nextElementSibling;
  if (isUsableTextInput(nextEl) && !claimed.has(nextEl)) {
    return nextEl;
  }

  // Only inspect tight single-field wrappers — never multi-column `.row` or `fieldset`
  // blocks where sibling fields (`variant`, `gene`, `location`) share one parent.
  const container = labelEl.closest('.form-group, .field, .input-group, td') || labelEl.parentElement;
  if (container) {
    const inputs = Array.from(container.querySelectorAll('input')).filter(
      (inp): inp is HTMLInputElement => isUsableTextInput(inp) && !claimed.has(inp),
    );
    if (inputs.length === 1) {
      return inputs[0];
    }
  }

  return undefined;
}

/** Sets an input/textarea value using native property setters so SPA frameworks register it. */
export function setNativeInputValue(
  inputEl: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const win = inputEl.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : undefined);
  const proto =
    inputEl.tagName.toUpperCase() === 'TEXTAREA'
      ? win?.HTMLTextAreaElement?.prototype ?? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : undefined)
      : win?.HTMLInputElement?.prototype ?? (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : undefined);
  const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
  if (nativeSetter) {
    nativeSetter.call(inputEl, value);
  } else {
    inputEl.value = value;
  }
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Resolves ClinVar/NCBI search inputs by explicit control `name`/`id` first,
 * falling back to label association only for unambiguous single-input groups.
 */
export function findClinVarInputs(doc: Document = document): ClinVarFormInputs {
  const inputs: ClinVarFormInputs = {};

  inputs.variant = pickBySelectors(doc, [
    'form[action*="/clinvar"] input[name="variant"]',
    'input[name="variant"]',
    'input#id_variant',
  ]);
  inputs.gene = pickBySelectors(doc, [
    'form[action*="/clinvar"] input[name="gene"]',
    'input[name="gene"]',
    'input#id_gene',
  ]);
  inputs.location = pickBySelectors(doc, [
    'form[action*="/clinvar"] input[name="location"]',
    'input[name="location"]',
    'input#id_location',
  ]);
  inputs.term = pickBySelectors(doc, [
    'form[action*="/snp"] input[name="term"]',
    'form[action*="/clinvar"] input[name="term"]',
    'input[name="term"]',
    'input#term',
    'input#query',
  ]);

  if (inputs.variant && inputs.gene && inputs.location) {
    return inputs;
  }

  const claimed = new Set<HTMLInputElement>(
    [inputs.variant, inputs.gene, inputs.location, inputs.term].filter(
      (el): el is HTMLInputElement => Boolean(el),
    ),
  );

  const scanElements = (elements: HTMLElement[]) => {
    for (const el of elements) {
      if (el.children.length > 3) continue;
      const text = (el.textContent ?? '').trim();
      if (!text || text.length > 40) continue;

      if (!inputs.variant && /^(Variant|Variant\s*ID|Variant\s*Name|Allele|Variant\s*Description|HGVS)[\s*:?*]*$/i.test(text)) {
        const match = findAssociatedSingleInput(el, doc, claimed);
        if (match) {
          inputs.variant = match;
          claimed.add(match);
        }
      } else if (!inputs.gene && /^(Gene|Gene\s*Symbol|Gene\s*Name|Gene\(s\)|Gene\s*\(HGNC\))[\s*:?*]*$/i.test(text)) {
        const match = findAssociatedSingleInput(el, doc, claimed);
        if (match) {
          inputs.gene = match;
          claimed.add(match);
        }
      } else if (!inputs.location && /^(Genomic\s*Location|Location|Coordinates|Genomic\s*Coordinates)[\s*:?*]*$/i.test(text)) {
        const match = findAssociatedSingleInput(el, doc, claimed);
        if (match) {
          inputs.location = match;
          claimed.add(match);
        }
      }
    }
  };

  scanElements(Array.from(doc.querySelectorAll<HTMLElement>('label, legend')));
  if (!inputs.variant || !inputs.gene) {
    scanElements(Array.from(doc.querySelectorAll<HTMLElement>('form span, form div')));
  }

  return inputs;
}

/** Syncs ClinVar's assembly selector (`GRCh38` / `GRCh37`) inside the target form/document. */
export function syncClinVarAssembly(scope: ParentNode, genomeBuild?: string): void {
  if (!genomeBuild) return;
  const targetBuild = genomeBuild === 'GRCh37' ? 'GRCh37' : 'GRCh38';

  const select = scope.querySelector<HTMLSelectElement>('select[name="assembly"], select#id_assembly');
  if (select) {
    const option = Array.from(select.options).find(
      (o) =>
        o.value.toUpperCase() === targetBuild.toUpperCase() ||
        (o.textContent ?? '').toUpperCase().includes(targetBuild.toUpperCase()),
    );
    if (option && select.value !== option.value) {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return;
  }

  const assemblyInputs = Array.from(
    scope.querySelectorAll<HTMLInputElement>('input[name="assembly"], input#id_assembly'),
  );
  for (const input of assemblyInputs) {
    const type = (input.getAttribute('type') || '').toLowerCase();
    if (type === 'radio') {
      if (input.value.toUpperCase() === targetBuild.toUpperCase() && !input.checked) {
        input.checked = true;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else if (type !== 'checkbox') {
      setNativeInputValue(input, targetBuild);
    }
  }
}

export function buildClinVarSearchFallbackUrl(
  mode: 'variant' | 'gene',
  value: string,
  genomeBuild?: string,
  origin = 'https://www.ncbi.nlm.nih.gov',
): string {
  const assembly = genomeBuild === 'GRCh37' ? 'GRCh37' : 'GRCh38';
  const params = new URLSearchParams();
  params.set('variant', mode === 'variant' ? value : '');
  params.set('gene', mode === 'gene' ? value : '');
  params.set('location', '');
  params.set('assembly', assembly);
  return `${origin}/clinvar/search/?${params.toString()}`;
}

export function submitFormSafely(form?: HTMLFormElement | null): void {
  if (!form) return;
  try {
    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
    } else {
      form.submit();
    }
  } catch {
    try {
      form.submit();
    } catch { /* navigation or mock form submission interrupted */ }
  }
}

/**
 * Fills ClinVar multi-field forms or legacy Entrez single-box (`term`) forms.
 * Clears stale sibling fields (`variant`/`gene`/`location`) when switching between
 * variant and gene searches, and never injects a gene symbol into `variant`.
 */
export function fillNCBIForm(options: NcbiAutofillOptions): NcbiAutofillResult {
  const doc = options.doc ?? document;
  const pathname = (options.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '')).toLowerCase();
  const origin = options.origin ?? (typeof window !== 'undefined' ? window.location.origin : 'https://www.ncbi.nlm.nih.gov');
  const isClinVarPath = pathname.startsWith('/clinvar');
  const inputs = findClinVarInputs(doc);
  const trimmed = options.value.trim();

  if (options.mode === 'variant') {
    if (options.clinvarFields && (inputs.variant || inputs.gene || inputs.location)) {
      const targetScope = (inputs.variant || inputs.gene || inputs.location)!;
      const vVal = options.clinvarFields.variant ?? '';
      const gVal = options.clinvarFields.gene ?? '';
      const lVal = options.clinvarFields.location ?? '';
      if (inputs.variant) setNativeInputValue(inputs.variant, vVal);
      if (inputs.gene) setNativeInputValue(inputs.gene, gVal);
      if (inputs.location) setNativeInputValue(inputs.location, lVal);
      syncClinVarAssembly(targetScope.form ?? doc, options.genomeBuild);
      if (targetScope.form) {
        return { handled: true, success: true, submitForm: targetScope.form };
      }
      if (isClinVarPath) {
        const assembly = options.genomeBuild === 'GRCh37' ? 'GRCh37' : 'GRCh38';
        const params = new URLSearchParams();
        params.set('variant', vVal);
        params.set('gene', gVal);
        params.set('location', lVal);
        params.set('assembly', assembly);
        return {
          handled: true,
          success: true,
          navigateUrl: `${origin}/clinvar/search/?${params.toString()}`,
        };
      }
      return { handled: true, success: false };
    }

    if (inputs.variant) {
      if (inputs.gene) setNativeInputValue(inputs.gene, '');
      if (inputs.location) setNativeInputValue(inputs.location, '');
      setNativeInputValue(inputs.variant, trimmed);
      syncClinVarAssembly(inputs.variant.form ?? doc, options.genomeBuild);
      if (inputs.variant.form) {
        return { handled: true, success: true, submitForm: inputs.variant.form };
      }
      if (isClinVarPath) {
        return {
          handled: true,
          success: true,
          navigateUrl: buildClinVarSearchFallbackUrl('variant', trimmed, options.genomeBuild, origin),
        };
      }
      return { handled: true, success: false };
    }
    if (inputs.term) {
      if (inputs.gene) setNativeInputValue(inputs.gene, '');
      if (inputs.location) setNativeInputValue(inputs.location, '');
      setNativeInputValue(inputs.term, trimmed);
      syncClinVarAssembly(inputs.term.form ?? doc, options.genomeBuild);
      if (inputs.term.form) {
        return { handled: true, success: true, submitForm: inputs.term.form };
      }
      if (isClinVarPath) {
        return {
          handled: true,
          success: true,
          navigateUrl: buildClinVarSearchFallbackUrl('variant', trimmed, options.genomeBuild, origin),
        };
      }
      return { handled: true, success: false };
    }
    if (isClinVarPath) {
      return {
        handled: true,
        success: true,
        navigateUrl: buildClinVarSearchFallbackUrl('variant', trimmed, options.genomeBuild, origin),
      };
    }
    return { handled: false, success: false };
  }

  // Gene mode: bare HGNC symbol belongs in `gene` input; `[gene]` qualifier is
  // strictly for single-box Entrez `term` queries (e.g. dbSNP /snp/).
  const bareGene = trimmed.replace(/\s*\[gene\]\s*$/i, '').trim();
  if (inputs.gene) {
    if (inputs.variant) setNativeInputValue(inputs.variant, '');
    if (inputs.location) setNativeInputValue(inputs.location, '');
    setNativeInputValue(inputs.gene, bareGene);
    syncClinVarAssembly(inputs.gene.form ?? doc, options.genomeBuild);
    if (inputs.gene.form) {
      return { handled: true, success: true, submitForm: inputs.gene.form };
    }
    if (isClinVarPath) {
      return {
        handled: true,
        success: true,
        navigateUrl: buildClinVarSearchFallbackUrl('gene', bareGene, options.genomeBuild, origin),
      };
    }
    return { handled: true, success: false };
  }
  if (inputs.term && !inputs.variant) {
    setNativeInputValue(inputs.term, `${bareGene}[gene]`);
    syncClinVarAssembly(inputs.term.form ?? doc, options.genomeBuild);
    if (inputs.term.form) {
      return { handled: true, success: true, submitForm: inputs.term.form };
    }
    if (isClinVarPath) {
      return {
        handled: true,
        success: true,
        navigateUrl: buildClinVarSearchFallbackUrl('gene', bareGene, options.genomeBuild, origin),
      };
    }
    return { handled: true, success: false };
  }
  if (isClinVarPath) {
    return {
      handled: true,
      success: true,
      navigateUrl: buildClinVarSearchFallbackUrl('gene', bareGene, options.genomeBuild, origin),
    };
  }
  return { handled: false, success: false };
}
