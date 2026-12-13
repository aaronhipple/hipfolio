import { render } from 'preact';
import { describe, expect, it } from 'vitest';
import { App } from './App';

describe('App', () => {
  it('renders StandBook title', () => {
    const container = document.createElement('div');
    render(<App />, container);
    expect(container.textContent).toContain('StandBook');
  });
});
