/** Full-height spinner shown until saved side panel state has loaded. */
export default function LoadingScreen({ background }: { background: string }) {
  return (
    <div className={`w-full h-screen ${background} flex items-center justify-center`}>
      <svg className="h-8 w-8 text-indigo-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <g>
          <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite" />
        </g>
      </svg>
    </div>
  );
}
