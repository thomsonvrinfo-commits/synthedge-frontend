import React from "react";

/**
 * Catches render errors so one broken screen shows a recovery message instead of a blank white app.
 * `resetKey` (e.g. the route path) clears the error automatically when the user navigates away.
 */
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("UI error caught by ErrorBoundary:", error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex flex-col items-center justify-center text-center gap-3 p-8 min-h-[50vh]" role="alert">
        <h2 className="text-lg font-bold">Something went wrong on this screen</h2>
        <p className="text-sm text-muted-foreground max-w-sm">
          Your data is safe. Try again, or reload the page if it keeps happening.
        </p>
        <div className="flex gap-2">
          <button
            onClick={() => this.setState({ error: null })}
            className="px-4 py-2 rounded-lg border border-border text-sm font-semibold hover:bg-secondary"
          >
            Try again
          </button>
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
