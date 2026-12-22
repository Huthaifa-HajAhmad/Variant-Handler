// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { exportTSV, exportExcel, exportPPT } from '../utils/exporters';
import { BatchItem } from '../lib/types';

describe('Exporters module', () => {
  let createdContents: string[] = [];
  let alertMessage = '';

  beforeEach(() => {
    createdContents = [];
    alertMessage = '';

    // Mock URL and anchor element click for downloadBlob
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock-url'),
      revokeObjectURL: vi.fn(),
    });

    const mockAnchor = {
      href: '',
      setAttribute: vi.fn(),
      click: vi.fn(),
    };

    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag === 'a') return mockAnchor as any;
      return document.createElement(tag);
    });

    vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
    vi.spyOn(document.body, 'removeChild').mockImplementation((node) => node);

    // Mock Blob constructor inspection
    const OriginalBlob = globalThis.Blob;
    vi.stubGlobal('Blob', class MockBlob extends OriginalBlob {
      constructor(parts: any[], options?: any) {
        super(parts, options);
        createdContents.push(Array.isArray(parts) ? parts.join('') : String(parts));
      }
    });
  });

  const onAlert = (msg: string) => {
    alertMessage = msg;
  };

  it('exportTSV alerts when workspace is completely empty', () => {
    exportTSV([], [], onAlert);
    expect(alertMessage).toContain('Workspace is empty');
  });

  it('exportTSV sanitizes formula injection characters (=, +, -, @) on indels, genes, and enrichment fields', () => {
    const queue: BatchItem[] = [
      {
        id: '1',
        input: 'chr7:g.140753336del',
        gene: '=HYPERLINK("http://evil.com")',
        enrichmentSnapshot: {
          rsId: '@SUM(1,2)',
          gnomadAf: 0.001,
          clinvarSignificance: '-Pathogenic',
          clinvarReview: '=2+2',
          snapshotAt: Date.now(),
        },
      },
    ];

    const history = ['=1+1', 'chr7:g.100insA'];

    exportTSV(queue, history, onAlert);

    expect(createdContents.length).toBeGreaterThan(0);
    const content = createdContents[createdContents.length - 1];

    // Verify TSV columns are escaped with leading single quote
    expect(content).toContain("'=HYPERLINK(\"http://evil.com\")");
    expect(content).toContain("'@SUM(1,2)");
    expect(content).toContain("'-Pathogenic");
    expect(content).toContain("'=2+2");
    expect(content).toContain("'=1+1");

    // Negative sign / dash alleles (like '-' for deletion/insertion) must have leading single quote
    expect(content).toContain("\t'-\t");
  });

  it('exportExcel and exportPPT handle null or undefined item.gene without throwing', () => {
    const queueWithNullGene: BatchItem[] = [
      {
        id: '2',
        input: '12-25245350-C-T',
        gene: undefined as any,
      },
    ];

    expect(() => {
      exportExcel(queueWithNullGene, [], onAlert);
    }).not.toThrow();

    expect(() => {
      exportPPT(queueWithNullGene, [], onAlert);
    }).not.toThrow();
  });

  it('exports have no notes column, and each slide shows the saved lookup snapshot instead', () => {
    const queue: BatchItem[] = [
      {
        id: '3',
        input: 'chr7:g.140753336A>T',
        gene: 'BRAF',
        enrichmentSnapshot: { rsId: 'rs113488022', gnomadAf: 0.0001, clinvarSignificance: 'Pathogenic', clinvarReview: 'reviewed by expert panel', snapshotAt: 0 },
      },
    ];

    exportTSV(queue, [], onAlert);
    const tsv = createdContents.at(-1)!;
    exportExcel(queue, [], onAlert);
    const xls = createdContents.at(-1)!;
    exportPPT(queue, [], onAlert);
    const ppt = createdContents.at(-1)!;
    expect(tsv).toContain('CLINICAL VARIANT BATCH QUEUE');
    expect(xls).toContain('Variant Coordinate');
    expect(ppt).toContain('Case Discussion');

    expect(tsv).not.toMatch(/Notes/i);
    expect(xls).not.toMatch(/Notes/i);
    expect(ppt).not.toMatch(/annotations recorded|Review Observations/i);
    expect(ppt).toContain('rs113488022');
    expect(ppt).toContain('Pathogenic');
  });

  it('marks Excel cells as text, so values like =1+1 are not run as formulas', () => {
    exportExcel([{ id: '4', input: '=1+1', gene: '=HYPERLINK("http://evil.example")' }], ['=2+2'], onAlert);
    const xls = createdContents.at(-1)!;
    expect(xls).toMatch(/td\s*\{[^}]*mso-number-format:\s*"\\@"/);
  });
});
