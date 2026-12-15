# Web Plain Text Editor

## About

This is a simple plain text viewer and editor for the web built with vanilla HTML CSS and JS, and the Wavefront design system. It's a part of my suite of simple web tools.

## Usage

Open `index.html` in a browser, or serve the folder with any static file server.

Start typing, or drop a text file on the page. One file is open at a time, and it is never uploaded. The limit is 20 MB.

In Chrome and Edge, saving writes to the file you opened. Other browsers don't let a page do that, so there saving downloads a copy.

Files are saved the way they were opened: the same line endings (LF, CRLF or CR) and the same encoding (UTF-8, UTF-16 with a byte order mark, or Windows-1252). Line endings can be changed in the menu. Two things do change a file: mixed line endings are all made the same, and a Windows-1252 file becomes UTF-8 if you type a character it has no room for. The editor tells you about both. Files in other old encodings open with the wrong letters.

The menu also has read only, line numbers, line wrapping, full width, a monospaced or proportional font, spell checking, and the word and character counts. All but read only are remembered. Full width sets wrapped text across the whole window, from the left, instead of in a column in the middle. The text is not kept when the page is closed, and the browser asks first if it isn't saved. Unsaved text does survive a reload, unless it is several megabytes long.

Click a line number to select the line, and drag or `Shift`+click to select more of them.

There can be more than one caret. Typing, deleting, pasting, indenting and the arrow keys then work at all of them, and undo takes it back at all of them. Pasting as many lines as there are carets puts one line at each. `Escape` or a plain click goes back to one.

| Key | Action |
| --- | --- |
| `Ctrl+O` | Open |
| `Ctrl+S` | Save |
| `Ctrl+Shift+S` | Save as |
| `Ctrl+F` | Find and replace |
| `Enter` `Shift+Enter` | Next or previous match, in the find field |
| `Ctrl+G` `Ctrl+Shift+G` | Next or previous match, while find is open |
| `Escape` | Close find |
| `Alt`+click | Add a caret, or take one away. Drag to select |
| `Shift+Alt`+click | A caret on every line from the last one to here. Click or drag sideways to select a block |
| `Ctrl+Alt+Up` `Ctrl+Alt+Down` | Add a caret on the line above or below |
| `Ctrl+D` | Select the word, then the next place it is at too |
| `Ctrl+Shift+L` | Select every place it is at |
| `Tab` `Shift+Tab` | Indent or outdent |
| `Escape`, then `Tab` | Move from the text to the controls |

On a Mac, use `⌘` in place of `Ctrl` and `⌥` in place of `Alt`.

## License

- This repository and most contained code is licensed under GNU GPLv3. See `./LICENSE.txt` for more info.
- The vendored [web-design-wavefront](https://github.com/SlopHobbyist/web-design-wavefront) is licensed under GNU GPLv3.
- The icons in `index.html` are Material Icons, licensed under Apache License 2.0. See `./vendored/web-design-wavefront/assets/icons-LICENSE.txt`.
