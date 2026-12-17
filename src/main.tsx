import '@fontsource/oswald/latin-400.css';
import '@fontsource/oswald/latin-500.css';
import '@fontsource/oswald/latin-600.css';
import { render } from 'preact';
import { App } from './App';
import './styles/global.css';

const container = document.getElementById('app');
if (container) {
  container.replaceChildren();
  render(<App />, container);
}
