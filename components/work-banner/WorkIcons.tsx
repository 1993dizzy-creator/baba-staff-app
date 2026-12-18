export const workSheetOutline = "M5 6h14v14H5z";
export const workSheetCheck = "M9 15l2 2 4-4";

export const workIcons = {
  leave: <path d={`${workSheetOutline}M8 4v4m8-4v4M5 10h14${workSheetCheck}`} />,
  supplier: <path d="M4 20h16M6 20V6l7-2v16m0-12h5v12M9 9h1m-1 4h1m-1 4h1m6-5h1m-1 4h1" />,
  reserves: <><rect x="4" y="6" width="16" height="13" rx="2" /><path d="M4 10h16m-5 4h2" /></>,
  bar: <path d="M5 5h14l-7 8-7-8Zm7 8v6m-4 0h8" />,
  holidays: <><circle cx="12" cy="12" r="9" /><path d="M10 8.5v7m4-7v7" /></>,
};
