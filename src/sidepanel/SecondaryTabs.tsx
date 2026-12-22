/**
 * Worklist and Tools tabs. Both panels are code-split (loaded on first open)
 * so the side panel's first paint stays small.
 */
import React from 'react';
import ErrorBoundary from '../components/ErrorBoundary';

const BatchQueuePanel = React.lazy(() => import('../components/BatchQueuePanel'));
const ToolsExportPanel = React.lazy(() => import('../components/ToolsExportPanel'));

function LazyTab({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <ErrorBoundary>
      <React.Suspense fallback={<div className="p-6 text-center text-xs opacity-60">Loading {label}...</div>}>
        {children}
      </React.Suspense>
    </ErrorBoundary>
  );
}

export function WorklistTab(props: React.ComponentProps<typeof BatchQueuePanel>) {
  return (
    <div className="animate-fade-in">
      <LazyTab label="Worklist">
        <BatchQueuePanel {...props} />
      </LazyTab>
    </div>
  );
}

export function ToolsTab(props: React.ComponentProps<typeof ToolsExportPanel>) {
  return (
    <LazyTab label="Tools">
      <ToolsExportPanel {...props} />
    </LazyTab>
  );
}
