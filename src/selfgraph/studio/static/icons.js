const paths = {
  plus: "M12 5v14M5 12h14",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  send: "M4 12h13 M12 6l6 6-6 6 M21 5v14",
  fit: "M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5",
  down: "M6 9l6 6 6-6",
  updown: "M8 9.5l4-4 4 4M8 14.5l4 4 4-4",
  review: "M4 6h16M4 12h8M4 18h8M15 16l2 2 4-5",
  clock: "M3 10a9 9 0 1 1 2 8 M3 4v6h6 M12 7v5l3 2",
  left: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  expand: "M7 17 17 7M7 7h10v10",
  reader: "M5 2h10l4 4v16H5z M14 2v5h5 M9 12h6 M9 16h4",
  refresh: "M20 10a8.4 8.4 0 1 0 0 5 M20 4v6h-6",
  code: "M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16",
  layers: "M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  menu: "M3 6h2m4 0h12M3 12h2m4 0h12M3 18h2m4 0h12",
  check: "M4 12l5 5L20 6",
  close: "M6 6l12 12M6 18 18 6",
  back: "M20 12H4m6-6-6 6 6 6",
  focus: "M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4 M8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0",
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
