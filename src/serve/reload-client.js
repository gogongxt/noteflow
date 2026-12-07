// Served only by the dev preview (`serve.ts --dev`): reload once a rebuild lands.
(() => {
  const source = new EventSource(document.currentScript.src.replace(/\.js$/, ""));
  let built = null;
  source.addEventListener("hello", (event) => {
    built = JSON.parse(event.data).id;
  });
  source.addEventListener("build", (event) => {
    if (JSON.parse(event.data).id !== built) location.reload();
  });
})();
