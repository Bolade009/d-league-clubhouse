/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./public/index.html",
    "./public/app.js",
    "./public/simulation-lab.js"
  ],
  theme: {
    extend: {
      fontFamily: {
        display: ['system-ui', '-apple-system', 'sans-serif']
      }
    }
  },
  plugins: [],
}
