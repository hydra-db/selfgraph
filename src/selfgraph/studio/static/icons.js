const paths = {
  plus: "M12 5v14M5 12h14",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  fit: "M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5",
  down: "M6 9l6 6 6-6",
  updown: "M8 9.5l4-4 4 4M8 14.5l4 4 4-4",
  review: "M4 6h16M4 12h8M4 18h8M15 16l2 2 4-5",
  clock: "M3 10a9 9 0 1 1 2 8 M3 4v6h6 M12 7v5l3 2",
  left: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  refresh: "M20 10a8.4 8.4 0 1 0 0 5 M20 4v6h-6",
  code: "M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16",
  layers: "M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  check: "M4 12l5 5L20 6",
  close: "M6 6l12 12M6 18 18 6",
  back: "M20 12H4m6-6-6 6 6 6",
};
function icon(key, size = 17) {
  const i = svg("svg", {
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    stroke: "currentColor",
    "stroke-width": 1.65,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    fill: "none",
    "aria-hidden": "true",
  });
  i.append(svg("path", { d: paths[key] }));
  return i;
}
