import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import Home from "./Home.svelte";
import Team from "./Team.svelte";
import Wall from "./Wall.svelte";

// One page for the whole front desk: the front page at /, the Wall at /wall, a transcript at /interns/:key, a team's
// board at /teams/:key.
const path = location.pathname.replace(/\/+$/, "");
const page = path === "" ? Home : path === "/wall" ? Wall : path.startsWith("/teams/") ? Team : App;
mount(page, { target: document.getElementById("app") as HTMLElement });
