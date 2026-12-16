/**
 * Dashboard extras fragment: account usage/cost panel, model mapping editor,
 * upstream model catalog viewer, and the no-cache routing hint.
 *
 * Self-contained: it injects its DOM and i18n entries at runtime, so
 * `markup.ts` and `i18n.ts` stay owned by the mainline dashboard fragments.
 * The host page must append this script after `DASHBOARD_CLIENT_CORE_SCRIPT`
 * and before `DASHBOARD_CLIENT_SETTINGS_SCRIPT`.
 */
export const DASHBOARD_EXTRAS_SCRIPT = `    // ==================== EXTRAS: COST / MAPPINGS / UPSTREAM ====================
    var usageCostCache = null;
    var usageCostRange = "today";
    var usageCostSeq = 0;
    var usageCostLoading = false;
    var usageCostError = "";
    var modelMappingsCache = [];
    var modelMappingsUpdatedAt = "";
    var modelMappingsLoaded = false;
    var upstreamModelsCache = [];
    var upstreamModelsSource = "";
    var upstreamModelsFetchedAt = "";
    var upstreamModelsLoaded = false;

    Object.assign(EN_STATIC, {
      "模型映射": "Model Mappings",
      "上游模型目录": "Upstream Models",
      "账号用量与成本": "Account Usage & Cost",
      "按网关记录的上游计价估算，金额单位为 USD 并保留 4 位小数；仅统计已计价请求。": "Estimated from upstream pricing recorded by the gateway, in USD with 4 decimals; priced requests only.",
      "总成本": "Total Cost",
      "已计价": "Priced",
      "成本 (USD)": "Cost (USD)",
      "已计价请求": "Priced Requests",
      "正在加载成本数据...": "Loading cost data...",
      "正在加载模型映射...": "Loading model mappings...",
      "正在加载上游模型目录...": "Loading upstream models...",
      "按调用方模型估算": "Estimated by requested model",
      "将客户端请求的模型名映射到上游目标模型；noCache 标记该映射走请求级无缓存路由。": "Map client-requested model names to upstream targets; noCache routes that mapping through the request-level no-cache path.",
      "新增映射": "Add Mapping",
      "保存映射": "Save Mappings",
      "保存中...": "Saving...",
      "对外模型 ID": "Public Model ID",
      "上游目标模型": "Upstream Target Model",
      "无缓存": "No Cache",
      "外部模型 ID 是客户端唯一可见的模型名，建议保持 claude-* 命名；上游目标模型仅在后台展示。": "The public model ID is the only model name visible to clients; keep it in the claude-* namespace. Upstream targets are shown only in the admin console.",
      "暂无模型映射，点击「新增映射」添加第一条。": "No model mappings yet — click Add Mapping to create the first one.",
      "每条映射都需要填写对外模型 ID 与上游目标模型。": "Each mapping needs both a public model ID and an upstream target.",
      "对外模型 ID 重复：": "Duplicate public model ID: ",
      "模型映射已保存并热生效。": "Model mappings saved and applied.",
      "模型映射已加载。": "Model mappings loaded.",
      "模型映射接口暂不可用": "Model mappings endpoint unavailable",
      "三层对应关系：上游档位 ID（quick-*，网关发给上游的 model）→ 底层模型（上游 turn_usage 实测返回的 Bedrock 模型 id）→ 对外模型名（claude-*，客户端唯一可见）。builtin 表示内置目录，fetched 表示最近一次从上游拉取。": "Three layers: upstream tier id (quick-*, the model field the gateway sends upstream) -> upstream model (Bedrock id observed in turn_usage) -> public model name (claude-*, the only id a client sees). builtin is the bundled catalog, fetched is the latest upstream pull.",
      "手动拉取": "Fetch Now",
      "拉取中...": "Fetching...",
      "模型 ID": "Model ID",
      "显示名称": "Display Name",
      "上下文窗口": "Context Window",
      "暂无上游模型数据。": "No upstream models available.",
      "上游模型接口暂不可用": "Upstream models endpoint unavailable",
      "目录仅用于后台查看与映射配置；对外响应不会暴露真实上游模型名。": "Catalog is for admin inspection and mapping only; client responses never expose real upstream model names.",
      "来源：已拉取": "Source: fetched",
      "来源：内置": "Source: builtin",
      "拉取于 ": "Fetched ",
      "无缓存路由（请求级开关）": "No-Cache Routing (Per-Request)",
      "单次请求跳过账号粘性与上游会话缓存，直接新建上游会话；以下两种写法等价，任选其一。": "A single request skips account affinity and upstream session caching and opens a fresh upstream session. The two forms below are equivalent; use either one.",
      "请求头写法：": "Header form:",
      "模型名后缀写法：": "Model suffix form:",
      "模型名后缀仅作用于当次请求；对外模型 id 仍限定在 claude-* 空间。": "The suffix applies to that request only; public model IDs remain restricted to the claude-* namespace.",
      "按调用方模型（客户端请求的 model）与公开单价估算。": "Estimated from the requested (client) model and public rates.",
      "区间内暂无模型用量": "No model usage in range",
      "区间内暂无账号用量数据": "No account usage in range",
      "成本接口暂不可用": "Cost endpoint unavailable",
      "账号": "Account"
    });

    function extrasRangeLabel() {
      return usageCostRange === "today" ? tr("今天", "Today") : usageCostRange === "7d" ? tr("近 7 天", "Last 7 Days") : tr("近 30 天", "Last 30 Days");
    }
    function extrasAccountLabel(account) {
      var key = String(account == null ? "" : account);
      var pool = poolSlotsCache || [];
      var hit = pool.find(function (s) { return s.slotId === key; });
      if (!hit) {
        hit = pool.find(function (s) {
          return (s.label && s.label === key) || (s.identity && s.identity.userEmail === key);
        });
      }
      if (!hit) return key || "—";
      return hit.label || (hit.identity && hit.identity.userEmail) || hit.maskedKey || key;
    }
    function extrasCostRowForSlot(slotId) {
      var s = (poolSlotsCache || []).find(function (x) { return x.slotId === slotId; });
      var keys = [String(slotId)];
      if (s) {
        if (s.label) keys.push(String(s.label));
        if (s.maskedKey) keys.push(String(s.maskedKey));
        if (s.identity && s.identity.userEmail) keys.push(String(s.identity.userEmail));
      }
      var rows = (usageCostCache && Array.isArray(usageCostCache.byAccount)) ? usageCostCache.byAccount : [];
      return rows.find(function (r) { return keys.indexOf(String(r.account || "")) >= 0; }) || null;
    }
    function accountCostBadgeHtml(slotId) {
      var row = extrasCostRowForSlot(slotId);
      if (!row) return "";
      return '<span class="pill mono" data-tip-title="' + esc(tr("区间成本", "Range cost")) +
        '" data-tip-val="' + esc(tr("按调用方模型估算 · ", "Requested-model estimate · ") + extrasRangeLabel()) + '">' +
        esc(fmtUsd(row.costUsd)) + '</span>';
    }
    window.setCostRange = (range) => {
      usageCostRange = range === "7d" || range === "30d" ? range : "today";
      renderUsageCost();
      void loadUsageCost();
    };
    async function loadUsageCost() {
      var seq = ++usageCostSeq;
      var range = usageCostRange;
      usageCostLoading = true;
      usageCostError = "";
      renderUsageCost();
      try {
        var res = await api("/v1/admin/usage/cost?range=" + encodeURIComponent(range));
        if (seq !== usageCostSeq) return;
        usageCostCache = res || {};
      } catch (e) {
        if (seq !== usageCostSeq) return;
        usageCostCache = null;
        usageCostError = (e && e.message) || tr("成本接口暂不可用", "Cost endpoint unavailable");
      } finally {
        if (seq === usageCostSeq) {
          usageCostLoading = false;
          renderUsageCost();
        }
      }
    }
    function renderUsageCost() {
      var rangeLabel = $("costRangeLabel");
      if (rangeLabel) rangeLabel.textContent = extrasRangeLabel();
      var seg = $("costRangeSeg");
      if (seg) {
        seg.querySelectorAll("button").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute("data-arg") === usageCostRange);
        });
      }
      var data = usageCostCache || {};
      var totals = data.totals || {};
      var byAccount = Array.isArray(data.byAccount) ? data.byAccount : [];
      var byModel = Array.isArray(data.byModel) ? data.byModel : [];
      if ($("costTotalUsd")) $("costTotalUsd").textContent = fmtUsd(totals.costUsd);
      if ($("costTotalReqs")) {
        $("costTotalReqs").textContent = tr(fmt(Number(totals.requests || 0)) + " 请求", fmt(Number(totals.requests || 0)) + " requests");
      }
      var pricedTotal = byAccount.reduce(function (sum, r) { return sum + Number(r.pricedRequests || 0); }, 0);
      if ($("costPricedReqs")) {
        $("costPricedReqs").textContent = tr("已计价 " + fmt(pricedTotal), "Priced " + fmt(pricedTotal));
      }
      var chips = $("costByModelChips");
      if (chips) {
        var topModels = byModel.slice().sort(function (a, b) { return Number(b.costUsd || 0) - Number(a.costUsd || 0); }).slice(0, 5);
        chips.innerHTML = topModels.length ? topModels.map(function (m) {
          var name = m.model || m.modelId || m.id || "—";
          return '<span class="pill mono" title="' + esc(tr("请求 ", "Requests ") + fmt(Number(m.requests || 0))) + '">' +
            esc(name) + ' · ' + fmtUsd(m.costUsd) + '</span>';
        }).join("") : (usageCostLoading ? "" : '<span class="bar-summary">' + esc(tr("区间内暂无模型用量", "No model usage in range")) + '</span>');
      }
      var body = $("costByAccountBody");
      if (!body) return;
      if (usageCostError) {
        body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:18px;">' + esc(usageCostError) + '</td></tr>';
        return;
      }
      if (usageCostLoading && !usageCostCache) {
        body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:18px;">' + esc(tr("正在加载成本数据...", "Loading cost data...")) + '</td></tr>';
        return;
      }
      if (!byAccount.length) {
        body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:18px;">' + esc(tr("区间内暂无账号用量数据", "No account usage in range")) + '</td></tr>';
        return;
      }
      body.innerHTML = byAccount.slice().sort(function (a, b) { return Number(b.costUsd || 0) - Number(a.costUsd || 0); }).map(function (r) {
        var req = Number(r.requests || 0);
        var priced = Number(r.pricedRequests || 0);
        return '<tr>' +
          '<td class="mono" style="font-size:12px;" title="' + esc(String(r.account || "")) + '">' + esc(extrasAccountLabel(r.account)) + '</td>' +
          '<td class="num-col mono" style="font-weight:600;">' + fmtUsd(r.costUsd) + '</td>' +
          '<td class="num-col mono">' + fmt(req) + '</td>' +
          '<td class="num-col mono" style="color:var(--fg-muted);">' + fmt(priced) + '</td>' +
        '</tr>';
      }).join("");
    }

    function renderModelMappings() {
      var body = $("mappingBody");
      if (body) {
        if (!modelMappingsCache.length) {
          body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:24px;">' +
            esc(modelMappingsLoaded
              ? tr("暂无模型映射，点击「新增映射」添加第一条。", "No model mappings yet — click Add Mapping to create the first one.")
              : tr("正在加载模型映射...", "Loading model mappings...")) +
            '</td></tr>';
        } else {
          body.innerHTML = modelMappingsCache.map(function (m, idx) {
            return '<tr>' +
              '<td><input type="text" class="mono" data-change="updateMappingDraft" data-pass="1" data-idx="' + idx + '" data-field="external" value="' + esc(m.external || "") + '" placeholder="claude-sonnet-4-5" aria-label="' + esc(tr("对外模型 ID", "Public Model ID")) + '" /></td>' +
              '<td><input type="text" class="mono" data-change="updateMappingDraft" data-pass="1" data-idx="' + idx + '" data-field="target" value="' + esc(m.target || "") + '" placeholder="claude-sonnet-4-5-20250929" aria-label="' + esc(tr("上游目标模型", "Upstream Target Model")) + '" /></td>' +
              '<td style="text-align:center;"><input type="checkbox" data-change="toggleMappingNoCache" data-pass="1" data-idx="' + idx + '"' + (m.noCache ? ' checked' : '') + ' aria-label="' + esc(tr("无缓存", "No Cache")) + '" /></td>' +
              '<td class="ops-cell"><button type="button" class="btn-xs btn-danger" data-click="removeMappingRow" data-arg="' + idx + '">' + esc(tr("删除", "Delete")) + '</button></td>' +
            '</tr>';
          }).join("");
        }
      }
      if ($("mappingUpdatedAt")) $("mappingUpdatedAt").textContent = modelMappingsUpdatedAt ? fmtLocalDateTime(modelMappingsUpdatedAt) : "—";
    }
    window.updateMappingDraft = (el) => {
      var idx = Number(el.getAttribute("data-idx"));
      var field = el.getAttribute("data-field");
      var row = modelMappingsCache[idx];
      if (!row || (field !== "external" && field !== "target")) return;
      row[field] = el.value;
    };
    window.toggleMappingNoCache = (el) => {
      var idx = Number(el.getAttribute("data-idx"));
      var row = modelMappingsCache[idx];
      if (!row) return;
      row.noCache = Boolean(el.checked);
    };
    window.removeMappingRow = (idx) => {
      var i = Number(idx);
      if (!Number.isInteger(i) || i < 0 || i >= modelMappingsCache.length) return;
      modelMappingsCache.splice(i, 1);
      renderModelMappings();
    };
    async function loadModelMappings(showToast) {
      try {
        var res = await api("/v1/admin/model-mappings");
        modelMappingsCache = Array.isArray(res && res.mappings)
          ? res.mappings.map(function (m) { return { external: m.external || "", target: m.target || "", noCache: Boolean(m.noCache) }; })
          : [];
        modelMappingsUpdatedAt = res && res.updatedAt ? String(res.updatedAt) : "";
        modelMappingsLoaded = true;
        renderModelMappings();
        if (showToast) notify(tr("模型映射已加载。", "Model mappings loaded."));
      } catch (e) {
        modelMappingsCache = [];
        modelMappingsUpdatedAt = "";
        modelMappingsLoaded = true;
        renderModelMappings();
        if ($("mappingBody")) {
          $("mappingBody").innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:24px;">' +
            esc((e && e.message) || tr("模型映射接口暂不可用", "Model mappings endpoint unavailable")) +
            '</td></tr>';
        }
      }
    }
    async function saveModelMappings() {
      var mappings = [];
      var seen = new Set();
      for (var i = 0; i < modelMappingsCache.length; i++) {
        var row = modelMappingsCache[i];
        var external = String(row.external || "").trim();
        var target = String(row.target || "").trim();
        if (!external && !target) continue;
        if (!external || !target) {
          notify(tr("每条映射都需要填写对外模型 ID 与上游目标模型。", "Each mapping needs both a public model ID and an upstream target."), true);
          return;
        }
        if (seen.has(external)) {
          notify(tr("对外模型 ID 重复：", "Duplicate public model ID: ") + external, true);
          return;
        }
        seen.add(external);
        mappings.push({ external: external, target: target, noCache: Boolean(row.noCache) });
      }
      if ($("saveMappingsBtn")) {
        $("saveMappingsBtn").disabled = true;
        $("saveMappingsBtn").textContent = tr("保存中...", "Saving...");
      }
      try {
        var res = await api("/v1/admin/model-mappings", { method: "POST", body: JSON.stringify({ mappings: mappings }) });
        modelMappingsCache = Array.isArray(res && res.mappings)
          ? res.mappings.map(function (m) { return { external: m.external || "", target: m.target || "", noCache: Boolean(m.noCache) }; })
          : [];
        modelMappingsUpdatedAt = res && res.updatedAt ? String(res.updatedAt) : "";
        renderModelMappings();
        notify(tr("模型映射已保存并热生效。", "Model mappings saved and applied."));
      } catch (e) {
        notify(e.message, true);
      } finally {
        if ($("saveMappingsBtn")) {
          $("saveMappingsBtn").disabled = false;
          $("saveMappingsBtn").textContent = tr("保存映射", "Save Mappings");
        }
      }
    }

    function renderUpstreamModels() {
      var body = $("upstreamModelsBody");
      if (body) {
        if (!upstreamModelsCache.length) {
          body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:24px;">' +
            esc(upstreamModelsLoaded
              ? tr("暂无上游模型数据。", "No upstream models available.")
              : tr("正在加载上游模型目录...", "Loading upstream models...")) +
            '</td></tr>';
        } else {
          body.innerHTML = upstreamModelsCache.map(function (m) {
            var ctx = m.contextWindow == null ? "—" : fmt(m.contextWindow);
            return '<tr>' +
              '<td class="mono" style="font-size:12px;">' + esc(m.id || "—") + '</td>' +
              '<td class="mono" style="font-size:12px;">' + esc(m.upstreamModel || "—") + '</td>' +
              '<td>' + esc(m.label || "—") + '</td>' +
              '<td class="num-col mono">' + ctx + '</td>' +
            '</tr>';
          }).join("");
        }
      }
      var badge = $("upstreamSourceBadge");
      if (badge) {
        badge.textContent = upstreamModelsSource === "fetched"
          ? tr("来源：已拉取", "Source: fetched")
          : upstreamModelsSource === "builtin" ? tr("来源：内置", "Source: builtin") : "—";
      }
      if ($("upstreamFetchedAt")) {
        $("upstreamFetchedAt").textContent = upstreamModelsFetchedAt
          ? tr("拉取于 ", "Fetched ") + fmtLocalDateTime(upstreamModelsFetchedAt)
          : "—";
      }
    }
    async function loadUpstreamModels(force) {
      var btn = $("refreshUpstreamBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("拉取中...", "Fetching...");
      }
      try {
        var res = await api("/v1/admin/upstream-models" + (force ? "/refresh" : ""), force ? { method: "POST", body: JSON.stringify({}) } : undefined);
        upstreamModelsCache = Array.isArray(res && res.models) ? res.models : [];
        upstreamModelsSource = res && res.source ? String(res.source) : "";
        upstreamModelsFetchedAt = res && res.fetchedAt ? String(res.fetchedAt) : "";
        upstreamModelsLoaded = true;
        renderUpstreamModels();
        if (force) notify(tr("上游模型目录已刷新（共 " + upstreamModelsCache.length + " 个模型）。", "Upstream catalog refreshed (" + upstreamModelsCache.length + " models)."));
      } catch (e) {
        upstreamModelsCache = [];
        upstreamModelsSource = "";
        upstreamModelsFetchedAt = "";
        upstreamModelsLoaded = true;
        renderUpstreamModels();
        if ($("upstreamModelsBody")) {
          $("upstreamModelsBody").innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--fg-muted);padding:24px;">' +
            esc((e && e.message) || tr("上游模型接口暂不可用", "Upstream models endpoint unavailable")) +
            '</td></tr>';
        }
        if (force) notify(e.message, true);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("手动拉取", "Fetch Now");
        }
      }
    }

    function extrasNavMarkup() {
      return '<button class="nav-item" data-tab="mappings">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 7h11"/><path d="M15 4l3 3-3 3"/><path d="M20 17H9"/><path d="M9 14l-3 3 3 3"/></svg>' +
        esc(tr("模型映射", "Model Mappings")) +
        '</button>' +
        '<button class="nav-item" data-tab="upstream">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>' +
        esc(tr("上游模型目录", "Upstream Models")) +
        '</button>';
    }
    function extrasCostPanelMarkup() {
      return '<div class="panel-box" id="credCostPanel">' +
        '<div class="panel-hdr">' +
          '<div><h2>' + esc(tr("账号用量与成本", "Account Usage & Cost")) + '</h2>' +
          '<p>' + esc(tr("按网关记录的上游计价估算，金额单位为 USD 并保留 4 位小数；仅统计已计价请求。", "Estimated from upstream pricing recorded by the gateway, in USD with 4 decimals; priced requests only.")) + '</p></div>' +
          '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">' +
            '<div class="seg seg-sm" id="costRangeSeg">' +
              '<button type="button" class="active" data-click="setCostRange" data-arg="today">' + esc(tr("今天", "Today")) + '</button>' +
              '<button type="button" data-click="setCostRange" data-arg="7d">' + esc(tr("近 7 天", "Last 7 Days")) + '</button>' +
              '<button type="button" data-click="setCostRange" data-arg="30d">' + esc(tr("近 30 天", "Last 30 Days")) + '</button>' +
            '</div>' +
            '<span class="mono" id="costRangeLabel" style="font-size:11.5px;color:var(--fg-muted);">—</span>' +
          '</div>' +
        '</div>' +
        '<div class="batch-bar"><div class="batch-bar-row">' +
          '<div class="batch-bar-group">' +
            '<span style="font-size:12px;color:var(--fg-muted);">' + esc(tr("总成本", "Total Cost")) + '</span>' +
            '<span class="mono" id="costTotalUsd" style="font-size:20px;font-weight:600;">$0.0000</span>' +
            '<span class="bar-summary" id="costTotalReqs">0 ' + esc(tr("请求数", "Requests")) + '</span>' +
            '<span class="bar-summary" id="costPricedReqs">' + esc(tr("已计价", "Priced")) + ' 0</span>' +
          '</div>' +
          '<div class="batch-bar-group" id="costByModelChips"></div>' +
        '</div></div>' +
        '<div class="table-wrap cost-table-wrap">' +
          '<table><thead><tr>' +
            '<th>' + esc(tr("账号", "Account")) + '</th>' +
            '<th class="num-col">' + esc(tr("成本 (USD)", "Cost (USD)")) + '</th>' +
            '<th class="num-col">' + esc(tr("请求数", "Requests")) + '</th>' +
            '<th class="num-col">' + esc(tr("已计价请求", "Priced Requests")) + '</th>' +
          '</tr></thead>' +
          '<tbody id="costByAccountBody"><tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:18px;">' + esc(tr("正在加载成本数据...", "Loading cost data...")) + '</td></tr></tbody>' +
          '</table>' +
        '</div>' +
      '</div>';
    }
    function extrasPanesMarkup() {
      return '<div class="view-pane" id="pane-mappings">' +
        '<div class="panel-box">' +
          '<div class="panel-hdr">' +
            '<div><h2>' + esc(tr("模型映射", "Model Mappings")) + '</h2>' +
            '<p>' + esc(tr("将客户端请求的模型名映射到上游目标模型；noCache 标记该映射走请求级无缓存路由。", "Map client-requested model names to upstream targets; noCache routes that mapping through the request-level no-cache path.")) + '</p></div>' +
            '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
              '<span class="mono" id="mappingUpdatedAt" style="font-size:11.5px;color:var(--fg-muted);">—</span>' +
              '<button type="button" id="addMappingBtn">+ ' + esc(tr("新增映射", "Add Mapping")) + '</button>' +
              '<button type="button" class="btn-solid" id="saveMappingsBtn">' + esc(tr("保存映射", "Save Mappings")) + '</button>' +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table class="mapping-table"><thead><tr>' +
            '<th style="width:36%;">' + esc(tr("对外模型 ID", "Public Model ID")) + '</th>' +
            '<th style="width:36%;">' + esc(tr("上游目标模型", "Upstream Target Model")) + '</th>' +
            '<th style="width:118px;">' + esc(tr("无缓存", "No Cache")) + '</th>' +
            '<th class="ops-cell">' + esc(tr("操作", "Actions")) + '</th>' +
          '</tr></thead><tbody id="mappingBody"><tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:24px;">' + esc(tr("正在加载模型映射...", "Loading model mappings...")) + '</td></tr></tbody></table></div>' +
          '<div class="alias-ref-foot" id="mappingFoot">' + esc(tr("外部模型 ID 是客户端唯一可见的模型名，建议保持 claude-* 命名；上游目标模型仅在后台展示。", "The public model ID is the only model name visible to clients; keep it in the claude-* namespace. Upstream targets are shown only in the admin console.")) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="view-pane" id="pane-upstream">' +
        '<div class="panel-box">' +
          '<div class="panel-hdr">' +
            '<div><h2>' + esc(tr("上游模型目录", "Upstream Models")) + '</h2>' +
            '<p>' + esc(tr("三层对应关系：上游档位 ID（quick-*，网关发给上游的 model）→ 底层模型（上游 turn_usage 实测返回的 Bedrock 模型 id）→ 对外模型名（claude-*，客户端唯一可见）。builtin 表示内置目录，fetched 表示最近一次从上游拉取。", "Three layers: upstream tier id (quick-*, the model field the gateway sends upstream) -> upstream model (Bedrock id observed in turn_usage) -> public model name (claude-*, the only id a client sees). builtin is the bundled catalog, fetched is the latest upstream pull.")) + '</p></div>' +
            '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
              '<span class="pill" id="upstreamSourceBadge">—</span>' +
              '<span class="mono" id="upstreamFetchedAt" style="font-size:11.5px;color:var(--fg-muted);">—</span>' +
              '<button type="button" class="btn-solid" id="refreshUpstreamBtn">' + esc(tr("手动拉取", "Fetch Now")) + '</button>' +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table class="upstream-table"><thead><tr>' +
            '<th>' + esc(tr("上游档位 ID", "Upstream Tier ID")) + '</th>' +
            '<th>' + esc(tr("底层模型", "Upstream Model")) + '</th>' +
            '<th>' + esc(tr("显示名称", "Display Name")) + '</th>' +
            '<th class="num-col">' + esc(tr("上下文窗口", "Context Window")) + '</th>' +
          '</tr></thead><tbody id="upstreamModelsBody"><tr><td colspan="3" style="text-align:center;color:var(--fg-muted);padding:24px;">' + esc(tr("正在加载上游模型目录...", "Loading upstream models...")) + '</td></tr></tbody></table></div>' +
          '<div class="alias-ref-foot" id="upstreamFoot">' + esc(tr("目录仅用于后台查看与映射配置；对外响应不会暴露真实上游模型名。", "Catalog is for admin inspection and mapping only; client responses never expose real upstream model names.")) + '</div>' +
        '</div>' +
      '</div>';
    }
    function extrasNoCacheMarkup() {
      return '<div class="setting-row" id="noCacheRoutingRow"><div class="setting-info">' +
        '<h3>' + esc(tr("无缓存路由（请求级开关）", "No-Cache Routing (Per-Request)")) + '</h3>' +
        '<p>' + esc(tr("单次请求跳过账号粘性与上游会话缓存，直接新建上游会话；以下两种写法等价，任选其一。", "A single request skips account affinity and upstream session caching and opens a fresh upstream session. The two forms below are equivalent; use either one.")) + '</p>' +
        '<p>' + esc(tr("请求头写法：", "Header form:")) + '<code class="env-chip">x-no-cache: 1</code></p>' +
        '<p>' + esc(tr("模型名后缀写法：", "Model suffix form:")) + '<code class="env-chip">claude-sonnet-4-5[nocache]</code></p>' +
        '<p>' + esc(tr("模型名后缀仅作用于当次请求；对外模型 id 仍限定在 claude-* 空间。", "The suffix applies to that request only; public model IDs remain restricted to the claude-* namespace.")) + '</p>' +
      '</div></div>';
    }
    function ensureOverviewCostCard() {
      if (document.getElementById("ovCost")) return;
      var strip = document.querySelector("#pane-overview .metric-strip");
      if (!strip) return;
      strip.insertAdjacentHTML("beforeend",
        '<div class="metric-cell"><div class="metric-k"><span>' + esc(tr("总成本", "Total Cost")) + '</span></div>' +
        '<div class="metric-v mono" id="ovCost">—</div>' +
        '<div class="metric-s" id="ovCostSub">' + esc(tr("按调用方模型估算", "Estimated by requested model")) + '</div></div>');
    }
    function injectDashboardExtras() {
      var navList = document.querySelector(".nav-list");
      var modelNav = navList ? navList.querySelector('.nav-item[data-tab="models"]') : null;
      if (navList && modelNav && !navList.querySelector('.nav-item[data-tab="mappings"]')) {
        modelNav.insertAdjacentHTML("afterend", extrasNavMarkup());
      }
      var credPane = document.getElementById("pane-credentials");
      if (credPane && !document.getElementById("credCostPanel")) {
        credPane.insertAdjacentHTML("afterbegin", extrasCostPanelMarkup());
      }
      var routingPane = document.getElementById("pane-routing");
      if (routingPane && !document.getElementById("noCacheRoutingRow")) {
        var firstBox = routingPane.querySelector(".panel-box");
        if (firstBox) firstBox.insertAdjacentHTML("beforeend", extrasNoCacheMarkup());
      }
      if (routingPane && !document.getElementById("pane-mappings")) {
        routingPane.insertAdjacentHTML("beforebegin", extrasPanesMarkup());
      }
      if (typeof tabTitles !== "undefined" && tabTitles) {
        tabTitles.mappings = function () { return tr("模型映射", "Model Mappings"); };
        tabTitles.upstream = function () { return tr("上游模型目录", "Upstream Models"); };
      }
      if (typeof switchTab === "function" && !window.__extrasSwitchTabWrapped) {
        window.__extrasSwitchTabWrapped = true;
        var extrasOrigSwitchTab = switchTab;
        switchTab = function (tab) {
          extrasOrigSwitchTab(tab);
          if (tab === "mappings") void loadModelMappings();
          if (tab === "upstream") void loadUpstreamModels();
          if (tab === "credentials" || tab === "overview") void loadUsageCost();
        };
      }
      if (typeof showConsole === "function" && !window.__extrasShowConsoleWrapped) {
        window.__extrasShowConsoleWrapped = true;
        var extrasOrigShowConsole = showConsole;
        showConsole = function () {
          var out = extrasOrigShowConsole.apply(null, arguments);
          void loadUsageCost();
          return out;
        };
      }
      if ($("addMappingBtn")) {
        $("addMappingBtn").onclick = function () {
          modelMappingsCache.push({ external: "", target: "", noCache: false });
          renderModelMappings();
        };
      }
      if ($("saveMappingsBtn")) $("saveMappingsBtn").onclick = function () { void saveModelMappings(); };
      if ($("refreshUpstreamBtn")) $("refreshUpstreamBtn").onclick = function () { void loadUpstreamModels(true); };
      renderModelMappings();
      renderUpstreamModels();
      ensureOverviewCostCard();
      if ($("appShell") && $("appShell").style.display === "grid") void loadUsageCost();
    }
    injectDashboardExtras();
    ["langToggleBtn", "loginLangBtn"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("click", function () {
        setTimeout(function () {
          renderUsageCost();
          renderModelMappings();
          renderUpstreamModels();
        }, 0);
      });
    });
`;
