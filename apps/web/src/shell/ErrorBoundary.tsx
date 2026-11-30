// Keeps a crash in one panel (or one screen) from unmounting the rest of the app, the canvas included.

import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  label: string;
  children: ReactNode;
}

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[${this.props.label}]`, error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="ln-panel-error" role="alert">
        {this.props.label} stopped working: {this.state.error.message}{' '}
        <button className="ln-link" onClick={() => this.setState({ error: null })}>
          Retry
        </button>
      </div>
    );
  }
}
