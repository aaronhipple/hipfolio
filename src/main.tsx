import { render } from 'preact';
import { App } from './App';
import './styles/global.css';

const container = document.getElementById('app');
if (container) {
  container.replaceChildren();
  render(<App />, container);
}
