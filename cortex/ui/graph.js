/**
 * FactoryLM Cortex — Interactive SVG Knowledge Graph & Plant Topology Visualizer
 * Zero external dependencies. Styled via arena.css (--fl-* design tokens).
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const TYPE_RANK = {
  plant: 0,
  line: 0,
  area: 0,
  system: 0,
  plc: 1,
  controller: 1,
  vfd: 1,
  drive: 1,
  equipment: 1,
  asset: 1,
  motor: 2,
  pump: 2,
  conveyor: 2,
  valve: 2,
  sensor: 2,
  component: 2,
  fault: 3,
  fault_code: 3,
  alarm: 3,
  symptom: 3,
  mode: 3,
  cause: 4,
  root_cause: 4,
  procedure: 4,
  action: 4,
  resolution: 4,
  spec: 4,
  parameter: 4,
  document: 4,
  manual: 4,
  episode: 4,
};

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

function truncate(str, maxLen) {
  const s = String(str ?? "");
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function classifyStatus(node) {
  const status = String(node.status || "").toLowerCase();
  const type = String(node.type || "").toLowerCase();
  if (
    status.includes("fault") ||
    status.includes("alarm") ||
    status.includes("error") ||
    status.includes("stop") ||
    status.includes("trip") ||
    status.includes("critical") ||
    type === "fault" ||
    type === "fault_code" ||
    type === "alarm"
  ) {
    return "status-fault";
  }
  if (
    status.includes("warn") ||
    status.includes("degrad") ||
    status.includes("hold") ||
    status.includes("caution")
  ) {
    return "status-warn";
  }
  if (
    status.includes("ok") ||
    status.includes("run") ||
    status.includes("healthy") ||
    status.includes("normal") ||
    status.includes("verified")
  ) {
    return "status-ok";
  }
  return "";
}

export class CortexGraphView {
  /**
   * @param {HTMLElement} container
   * @param {{ onSelect?: (node: object|null, edges: object[]) => void, onCounts?: (nodes: number, edges: number) => void }} options
   */
  constructor(container, options = {}) {
    this.container = container;
    this.onSelect = options.onSelect || (() => {});
    this.onCounts = options.onCounts || (() => {});

    this.rawNodes = [];
    this.rawEdges = [];
    this.activatedOnly = false;
    this.selectedId = null;

    this.scale = 1;
    this.tx = 24;
    this.ty = 24;
    this.dragging = false;
    this.dragStart = { x: 0, y: 0 };

    this._initSvg();
    this.render();
  }

  _initSvg() {
    this.container.innerHTML = "";
    const markerId = `arrow-${Math.random().toString(36).slice(2, 8)}`;
    const markerActId = `${markerId}-act`;
    this.markerId = markerId;
    this.markerActId = markerActId;

    this.svg = createSvgEl("svg", {
      class: "graph-svg",
      viewBox: "0 0 900 360",
      preserveAspectRatio: "xMidYMid meet",
    });

    const defs = createSvgEl("defs");
    defs.appendChild(this._makeArrowMarker(markerId, "var(--fl-line-strong)"));
    defs.appendChild(this._makeArrowMarker(markerActId, "var(--fl-accent)"));
    this.svg.appendChild(defs);

    this.viewport = createSvgEl("g", { class: "graph-viewport" });
    this.edgesLayer = createSvgEl("g", { class: "graph-edges" });
    this.nodesLayer = createSvgEl("g", { class: "graph-nodes" });
    this.viewport.appendChild(this.edgesLayer);
    this.viewport.appendChild(this.nodesLayer);
    this.svg.appendChild(this.viewport);

    this.emptyText = createSvgEl("text", {
      x: 450,
      y: 180,
      "text-anchor": "middle",
      fill: "var(--fl-faint)",
      "font-size": "13",
      "font-family": "var(--fl-font)",
    });
    this.emptyText.textContent = "No graph nodes activated yet.";
    this.svg.appendChild(this.emptyText);

    this.container.appendChild(this.svg);
    this._bindPanZoom();
  }

  _makeArrowMarker(id, fillColor) {
    const marker = createSvgEl("marker", {
      id,
      viewBox: "0 0 10 10",
      refX: 9,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: "auto-start-reverse",
    });
    marker.appendChild(
      createSvgEl("path", {
        d: "M 0 1 L 10 5 L 0 9 z",
        fill: fillColor,
      }),
    );
    return marker;
  }

  _bindPanZoom() {
    this.svg.addEventListener("mousedown", (e) => {
      if (e.target.closest(".graph-node")) return;
      this.dragging = true;
      this.dragStart = { x: e.clientX - this.tx, y: e.clientY - this.ty };
    });

    window.addEventListener("mousemove", (e) => {
      if (!this.dragging) return;
      this.tx = e.clientX - this.dragStart.x;
      this.ty = e.clientY - this.dragStart.y;
      this._applyTransform();
    });

    window.addEventListener("mouseup", () => {
      this.dragging = false;
    });

    this.svg.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        this.scale = Math.min(2.6, Math.max(0.35, this.scale * factor));
        this._applyTransform();
      },
      { passive: false },
    );
  }

  _applyTransform() {
    this.viewport.setAttribute(
      "transform",
      `translate(${this.tx.toFixed(1)}, ${this.ty.toFixed(1)}) scale(${this.scale.toFixed(3)})`,
    );
  }

  zoomIn() {
    this.scale = Math.min(2.6, this.scale * 1.2);
    this._applyTransform();
  }

  zoomOut() {
    this.scale = Math.max(0.35, this.scale / 1.2);
    this._applyTransform();
  }

  fit() {
    if (!this._bounds) {
      this.scale = 1;
      this.tx = 24;
      this.ty = 24;
      this._applyTransform();
      return;
    }
    const { width, height } = this._bounds;
    const viewW = 900;
    const viewH = 360;
    const pad = 28;
    const sx = (viewW - pad * 2) / Math.max(width, 1);
    const sy = (viewH - pad * 2) / Math.max(height, 1);
    this.scale = Math.min(1.15, Math.max(0.4, Math.min(sx, sy)));
    this.tx = (viewW - width * this.scale) / 2;
    this.ty = (viewH - height * this.scale) / 2;
    this._applyTransform();
  }

  setActivatedOnly(flag) {
    this.activatedOnly = Boolean(flag);
    this.render();
  }

  setData(nodes = [], edges = []) {
    const nodeMap = new Map();
    for (const n of nodes || []) {
      if (!n || !n.id) continue;
      const existing = nodeMap.get(n.id);
      if (existing) {
        nodeMap.set(n.id, {
          ...existing,
          ...n,
          activated: Boolean(existing.activated || n.activated),
        });
      } else {
        nodeMap.set(n.id, { ...n });
      }
    }

    const edgeSet = new Map();
    for (const e of edges || []) {
      if (!e || !e.source || !e.target) continue;
      const key = `${e.source}->${e.target}:${e.relation || ""}`;
      const existing = edgeSet.get(key);
      if (existing) {
        edgeSet.set(key, {
          ...existing,
          ...e,
          activated: Boolean(existing.activated || e.activated),
        });
      } else {
        edgeSet.set(key, { ...e });
      }
      if (!nodeMap.has(e.source)) {
        nodeMap.set(e.source, { id: e.source, label: e.source, type: "entity", activated: Boolean(e.activated) });
      }
      if (!nodeMap.has(e.target)) {
        nodeMap.set(e.target, { id: e.target, label: e.target, type: "entity", activated: Boolean(e.activated) });
      }
    }

    this.rawNodes = Array.from(nodeMap.values());
    this.rawEdges = Array.from(edgeSet.values());
    this.render();
    this.fit();
  }

  mergeData(nodes = [], edges = []) {
    this.setData([...this.rawNodes, ...(nodes || [])], [...this.rawEdges, ...(edges || [])]);
  }

  clear() {
    this.rawNodes = [];
    this.rawEdges = [];
    this.selectedId = null;
    this.render();
    this.onSelect(null, []);
  }

  render() {
    this.edgesLayer.innerHTML = "";
    this.nodesLayer.innerHTML = "";

    let nodes = this.rawNodes;
    if (this.activatedOnly) {
      nodes = nodes.filter((n) => n.activated || classifyStatus(n) === "status-fault");
    }
    const visibleIds = new Set(nodes.map((n) => n.id));
    const edges = this.rawEdges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));

    this.onCounts(nodes.length, edges.length);

    if (nodes.length === 0) {
      this.emptyText.style.display = "block";
      this._bounds = null;
      return;
    }
    this.emptyText.style.display = "none";

    // Deterministic layered layout by entity type rank
    const columns = new Map();
    for (const n of nodes) {
      const t = String(n.type || "entity").toLowerCase();
      const rank = TYPE_RANK[t] !== undefined ? TYPE_RANK[t] : 2;
      if (!columns.has(rank)) columns.set(rank, []);
      columns.get(rank).push(n);
    }

    const sortedRanks = Array.from(columns.keys()).sort((a, b) => a - b);
    const nodeW = 152;
    const nodeH = 44;
    const colGap = 215;
    const rowGap = 64;

    const positions = new Map();
    let maxW = 0;
    let maxH = 0;

    sortedRanks.forEach((rank, colIdx) => {
      const colNodes = columns.get(rank);
      // Put activated / faulted nodes near the top of their column
      colNodes.sort((a, b) => Number(Boolean(b.activated)) - Number(Boolean(a.activated)));
      colNodes.forEach((node, rowIdx) => {
        const x = colIdx * colGap;
        const y = rowIdx * rowGap;
        positions.set(node.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
        maxW = Math.max(maxW, x + nodeW);
        maxH = Math.max(maxH, y + nodeH);
      });
    });

    this._bounds = { width: maxW, height: maxH };

    // Draw edges first
    for (const edge of edges) {
      const p1 = positions.get(edge.source);
      const p2 = positions.get(edge.target);
      if (!p1 || !p2) continue;

      const x1 = p1.x + nodeW;
      const y1 = p1.cy;
      const x2 = p2.x;
      const y2 = p2.cy;

      let d;
      let lx;
      let ly;
      if (Math.abs(p1.x - p2.x) < 10) {
        // Same column vertical curve
        const bend = 36;
        d = `M ${p1.x + nodeW} ${y1} C ${p1.x + nodeW + bend} ${y1}, ${p2.x + nodeW + bend} ${y2}, ${p2.x + nodeW} ${y2}`;
        lx = p1.x + nodeW + bend + 8;
        ly = (y1 + y2) / 2;
      } else if (x1 <= x2) {
        const mx = (x1 + x2) / 2;
        d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
        lx = mx;
        ly = (y1 + y2) / 2 - 5;
      } else {
        // Back-edge curve
        const startX = p1.x;
        const endX = p2.x + nodeW;
        const mx = (startX + endX) / 2;
        d = `M ${startX} ${y1} C ${mx} ${y1 - 24}, ${mx} ${y2 - 24}, ${endX} ${y2}`;
        lx = mx;
        ly = (y1 + y2) / 2 - 18;
      }

      const edgeClass = edge.activated ? "graph-edge activated" : "graph-edge";
      const path = createSvgEl("path", {
        d,
        class: edgeClass,
        "marker-end": `url(#${edge.activated ? this.markerActId : this.markerId})`,
      });
      this.edgesLayer.appendChild(path);

      if (edge.relation) {
        const label = createSvgEl("text", {
          x: lx,
          y: ly,
          class: "graph-edge-label",
        });
        label.textContent = truncate(edge.relation, 20);
        this.edgesLayer.appendChild(label);
      }
    }

    // Draw nodes
    for (const node of nodes) {
      const pos = positions.get(node.id);
      if (!pos) continue;

      const classes = ["graph-node"];
      if (node.activated) classes.push("activated");
      const statusCls = classifyStatus(node);
      if (statusCls) classes.push(statusCls);
      if (this.selectedId === node.id) classes.push("selected");

      const g = createSvgEl("g", {
        class: classes.join(" "),
        transform: `translate(${pos.x}, ${pos.y})`,
        "data-node-id": node.id,
      });

      const titleEl = createSvgEl("title");
      titleEl.textContent = `${node.label || node.id}\nType: ${node.type || "entity"}\nSource: ${node.source || "kg"}${node.status ? `\nStatus: ${node.status}` : ""}`;
      g.appendChild(titleEl);

      g.appendChild(
        createSvgEl("rect", {
          class: "graph-node-rect",
          width: nodeW,
          height: nodeH,
        }),
      );

      const typeText = createSvgEl("text", {
        x: 10,
        y: 15,
        class: "graph-node-type",
      });
      const sourceTag = node.source ? ` · ${node.source}` : "";
      typeText.textContent = truncate(`${node.type || "entity"}${sourceTag}`, 22);
      g.appendChild(typeText);

      const labelText = createSvgEl("text", {
        x: 10,
        y: 32,
        class: "graph-node-label",
      });
      labelText.textContent = truncate(node.label || node.id, 21);
      g.appendChild(labelText);

      g.addEventListener("click", (e) => {
        e.stopPropagation();
        this.selectedId = node.id;
        this.render();
        const related = this.rawEdges.filter((ed) => ed.source === node.id || ed.target === node.id);
        this.onSelect(node, related);
      });

      this.nodesLayer.appendChild(g);
    }
  }
}
