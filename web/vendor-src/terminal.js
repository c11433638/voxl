import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import css from '@xterm/xterm/css/xterm.css';
const style = document.createElement('style');
style.textContent = css;
document.head.append(style);
window.voxlTerm = { Terminal, FitAddon, SearchAddon };
