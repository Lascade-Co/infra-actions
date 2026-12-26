import { render } from "preact";
import { App } from "./app";
import "./styles.css";
import "./live.css";

render(<App />, document.getElementById("app")!);
