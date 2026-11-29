import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import Wall from "./Wall.svelte";

// One page for the whole front desk: the Wall at /, a transcript at /interns/:key.
mount(location.pathname === "/" ? Wall : App, { target: document.getElementById("app") as HTMLElement });
