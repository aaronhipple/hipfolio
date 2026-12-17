import '@fontsource/oswald/400.css';
import '@fontsource/oswald/500.css';
import '@fontsource/oswald/600.css';
import { render } from 'preact';
import { App } from './App';
import './styles/global.css';

const container = document.getElementById('app');
if (container) {
  render(<App />, container);
}
