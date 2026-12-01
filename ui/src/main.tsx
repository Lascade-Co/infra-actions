import { render } from "preact";
import { MapView } from "./map/MapView";
import "./styles.css";

// Task 9 replaces this with the app shell and hash routes.
render(
  <MapView
    onEdit={(name) => {
      location.hash = `#droplets/${name}`;
    }}
    onAdopt={() => {
      location.hash = "#droplets/new";
    }}
  />,
  document.getElementById("app")!,
);
