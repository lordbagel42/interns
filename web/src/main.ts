import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import Team from "./Team.svelte";
import Wall from "./Wall.svelte";

// One page for the whole front desk: the Wall at /, a transcript at /interns/:key, a team's board at /teams/:key.
const page = location.pathname === "/" ? Wall : location.pathname.startsWith("/teams/") ? Team : App;
mount(page, { target: document.getElementById("app") as HTMLElement });
