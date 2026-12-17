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
    var modelMappingsLoaded = false;
    var upstreamModelsCache = [];
    var upstreamModelsSource = "";
    var upstreamModelsFetchedAt = "";
    var upstreamModelsLoaded = false;

    Object.assign(EN_STATIC, {
      "+ 新增对外模型": "+ Add Public Model",
      "保存": "Save",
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
      "对外模型 ID": "Public Model ID",
      "模型映射接口暂不可用": "Model mappings endpoint unavailable",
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
      const sorted = usageCostError ? [] : byAccount.toSorted((a, b) => Number(b.costUsd || 0) - Number(a.costUsd || 0));
      const costPage = pageRows("costByAccountBody", sorted, renderUsageCost, { filter: usageCostRange });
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
      body.innerHTML = costPage.map(function (r) {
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

    function applyModelMappings(res) {
      if (!Array.isArray(res?.mappings)) throw new Error(tr("模型映射接口暂不可用", "Model mappings endpoint unavailable"));
      modelMappingsCache = res.mappings;
      modelMappingsLoaded = true;
      renderModelsTable();
    }
    async function loadModelMappings() {
      try {
        applyModelMappings(await api("/v1/admin/model-mappings"));
      } catch (e) {
        notify(e.message, true);
      }
    }

    function tierInfo(target) {
      const raw = String(target || "").trim().toLowerCase();
      return { name: raw, variant: "" };
    }

    function tierMarkup(target) {
      const { name, variant } = tierInfo(target);
      return '<span class="tier-name mono">' + esc(name || tr("未配置", "Unconfigured")) + '</span>' +
        (variant ? '<span class="tier-variant pill">' + esc(variant) + '</span>' : "");
    }

    function modelIdentity(entry) {
      const measured = entry?.observedSource === "measured";
      const source = entry?.upstreamModel ? (measured ? "measured" : "catalog") : "unknown";
      const value = entry?.upstreamModel
        ? '<span class="mono">' + esc(entry.upstreamModel) + '</span><span class="model-source">' +
          esc(measured ? "measured" : "catalog") + '</span>'
        : '<span class="model-empty">' + esc(upstreamModelsLoaded ? "unknown" : "loading") + '</span>';
      return '<span class="model-identity" data-source="' + source + '">' + value + '</span>';
    }

    function modelRows() {
      const tiers = new Map(upstreamModelsCache.map(m => [m.id, m]));
      return modelMappingsCache.map(mapping => {
        const item = modelsCatalogCache.find(candidate => candidate.id.toLowerCase() === mapping.target.toLowerCase());
        const target = mapping.target;
        return { id: mapping.external, item, mapping, target, entry: tiers.get(target),
          enabled: mapping.enabled !== false && item?.enabled !== false };
      });
    }

    function renderUpstreamCatalogBlock() {
      const body = $("upstreamCatalogBody");
      $("upstreamCatalogSource").textContent = upstreamModelsSource === "fetched"
        ? tr("上游目录", "Fetched catalog") + (upstreamModelsFetchedAt ? " · " + fmtLocalDateTime(upstreamModelsFetchedAt) : "")
        : upstreamModelsSource === "builtin" ? tr("内置目录", "Built-in catalog") : "";
      body.innerHTML = pageRows("upstreamCatalogBody", upstreamModelsCache, renderUpstreamCatalogBlock).map(m => {
        const source = m.upstreamModel ? (m.observedSource === "measured" ? "measured" : "catalog") : "unknown";
        const observed = m.observedSource === "measured" && m.observedAt ? fmtLocalDateTime(m.observedAt) : "";
        return '<tr><td>' + tierMarkup(m.id) + '</td><td>' + modelIdentity(m) +
          '</td><td class="model-date" title="' + esc(observed) + '">' + esc(source) + '</td><td class="num-col mono">' +
          (m.contextWindow == null ? "—" : fmt(m.contextWindow)) + '</td></tr>';
      }).join("") || '<tr><td colspan="4" class="model-empty">' +
        esc(upstreamModelsLoaded ? tr("暂无上游模型数据。", "No upstream models available.") : tr("正在加载上游模型目录...", "Loading upstream models...")) + '</td></tr>';
    }

    function renderUnifiedModelRows(rows) {
      $("addMappingBtn").disabled = !modelMappingsLoaded;
      $("modelsManageBody").innerHTML = rows.map(({ id, item, mapping, target, enabled, entry }) => {
        const safeId = esc(id);
        const select = '<input type="checkbox" data-change="toggleModelSelect" data-arg="' + safeId +
          '" aria-label="' + safeId + '"' + (selectedModelIds.has(id) ? " checked" : "") + ' />';
        const status = enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled");
        return '<tr><td>' + select + '</td>' +
          '<td><span class="public-model-id mono">' + safeId + '</span></td>' +
          '<td><button type="button" class="model-status' + (enabled ? ' enabled' : '') + '" data-click="toggleModelRow" data-pass="1" data-id="' + safeId + '" data-enabled="' + String(enabled) + '">' + esc(status) + '</button></td>' +
          '<td>' + tierMarkup(target) + '</td><td>' + modelIdentity(entry) + '</td>' +
          '<td class="ops-cell"><span class="ops-stack">' +
          '<button type="button" data-click="editModelMapping" data-arg="' + safeId +
          '" class="btn-xs"' + (modelMappingsLoaded ? "" : " disabled") + '>' + esc(tr("编辑", "Edit")) + '</button>' +
          '<button type="button" data-click="deleteModelMapping" data-arg="' + safeId + '" class="btn-xs btn-danger">' + esc(tr("删除", "Delete")) + '</button>' +
          '</span></td></tr>';
      }).join("") || '<tr><td colspan="6" class="model-empty">' + esc(tr("无匹配模型", "No matching models")) + '</td></tr>';
    }

    let editingModel = null;
    let mappingSaving = false;
    function mappingTargetValue() {
      return $("mappingTarget").value === "__custom__" ? $("mappingCustom").value.trim() : $("mappingTarget").value;
    }
    function refreshMappingPreview() {
      const custom = $("mappingTarget").value === "__custom__";
      $("mappingCustom").hidden = !custom;
      $("mappingCustom").required = custom;
      const target = mappingTargetValue();
      $("mappingPreview").innerHTML = modelIdentity(upstreamModelsCache.find(m => m.id === target));
    }
    window.editModelMapping = function (id) {
      if (!modelMappingsLoaded || mappingSaving) return;
      editingModel = id ? modelRows().find(row => row.id === id) : null;
      if (id && !editingModel) return;
      const row = editingModel;
      const dialog = $("modelMappingDialog");
      $("mappingTitle").textContent = row ? tr("编辑模型映射", "Edit mapping") : tr("新增对外模型", "Add public model");
      $("mappingExternal").value = id || "";
      $("mappingExternal").readOnly = false;
      $("mappingEnabled").checked = row?.mapping?.enabled !== false;
      $("mappingRemove").hidden = !row;
      $("mappingError").hidden = true;
      const selected = row?.target || "";
      const choices = new Set(upstreamModelsCache.map(m => m.id).filter(id => id && id !== "quick-advanced"));
      if (!choices.size) ["quick-fast", "quick-balanced", "quick-smart"].forEach(id => choices.add(id));
      if (selected) choices.add(selected);
      const picker = $("mappingTarget");
      picker.replaceChildren(new Option(tr("选择上游档位", "Choose upstream tier"), ""));
      for (const target of choices) {
        const { name, variant } = tierInfo(target);
        picker.add(new Option(variant ? name + " · " + variant : name, target));
      }
      picker.add(new Option(tr("自定义…", "Custom…"), "__custom__"));
      picker.value = selected;
      $("mappingCustom").value = "";
      refreshMappingPreview();
      dialog.showModal();
      (row ? picker : $("mappingExternal")).focus();
    };

    async function saveMapping(remove = false) {
      if (mappingSaving) return;
      const row = editingModel;
      const external = $("mappingExternal").value.trim();
      const target = mappingTargetValue();
      const enabled = $("mappingEnabled").checked;
      const error = $("mappingError");
      error.hidden = true;
      const original = row?.mapping;
      const unchanged = row && external === row.id && target === row.target && enabled === (original?.enabled !== false);
      if (!remove && unchanged) return $("modelMappingDialog").close();
      if (!remove && (!external || !target || modelRows().some(m => m.id !== row?.id && m.id.toLowerCase() === external.toLowerCase()))) {
        error.textContent = external && target ? tr("对外模型 ID 已存在", "Public ID already exists") : tr("请填写模型 ID 并选择档位", "Enter an ID and select a tier");
        error.hidden = false;
        return;
      }
      const originalId = original?.external?.toLowerCase();
      const mappings = modelMappingsCache.filter(m => m.external.toLowerCase() !== originalId)
        .map(m => ({ external: m.external, target: m.target, noCache: Boolean(m.noCache), enabled: m.enabled !== false }));
      if (!remove) {
        mappings.push({ external, target, noCache: Boolean(original?.noCache), enabled });
      }
      mappingSaving = true;
      const dialog = $("modelMappingDialog");
      const buttons = dialog.querySelectorAll("button");
      buttons.forEach(b => b.disabled = true);
      try {
        const response = await api("/v1/admin/model-mappings", { method: "POST", body: JSON.stringify({ mappings }) });
        applyModelMappings(response);
        if (!row || row.id !== external) $("modelSearchInput").value = "";
        await loadModelsCatalog();
        dialog.close();
        notify(tr("模型映射已更新", "Mapping updated"));
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      } finally {
        mappingSaving = false;
        buttons.forEach(b => b.disabled = false);
      }
    }

    async function saveUserMappings(nextMappings, message) {
      const response = await api("/v1/admin/model-mappings", {
        method: "POST",
        body: JSON.stringify({ mappings: nextMappings }),
      });
      applyModelMappings(response);
      await loadModelsCatalog();
      if (message) notify(message);
    }

    window.toggleModelRow = async (el) => {
      const id = el.getAttribute("data-id") || "";
      const row = modelRows().find(item => item.id === id);
      if (!row) return;
      const enabled = el.getAttribute("data-enabled") !== "true";
      try {
        const mappings = modelMappingsCache.map(item => ({ external: item.external, target: item.target, noCache: Boolean(item.noCache), enabled: item.external === id ? enabled : item.enabled !== false }));
        await saveUserMappings(mappings, enabled ? tr("映射已启用", "Mapping enabled") : tr("映射已禁用", "Mapping disabled"));
      } catch (e) { notify(e.message, true); }
    };

    window.deleteModelMapping = async (id) => {
      const row = modelRows().find(item => item.id === id);
      if (!row) return;
      const ok = await uiConfirm({
        title: tr("删除模型映射", "Delete model mapping"),
        desc: tr("删除后客户端将无法使用这个对外模型 ID。", "Clients will no longer be able to use this public model ID."),
        okText: tr("删除", "Delete"), danger: true,
      });
      if (!ok) return;
      try {
        await saveUserMappings(modelMappingsCache.filter(item => item.external !== id)
          .map(item => ({ external: item.external, target: item.target, noCache: Boolean(item.noCache), enabled: item.enabled !== false })), tr("映射已删除", "Mapping deleted"));
      } catch (e) { notify(e.message, true); }
    };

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
        renderModelsTable();
        renderUpstreamCatalogBlock();
        if (force) notify(tr("上游模型目录已刷新（共 " + upstreamModelsCache.length + " 个模型）。", "Upstream catalog refreshed (" + upstreamModelsCache.length + " models)."));
      } catch (e) {
        upstreamModelsCache = [];
        upstreamModelsSource = "";
        upstreamModelsFetchedAt = "";
        upstreamModelsLoaded = true;
        renderModelsTable();
        renderUpstreamCatalogBlock();
        if (force) notify(e.message, true);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("刷新上游目录", "Refresh Catalog");
        }
      }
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
      var credPane = document.getElementById("pane-credentials");
      if (credPane && !document.getElementById("credCostPanel")) {
        credPane.insertAdjacentHTML("afterbegin", extrasCostPanelMarkup());
      }
      var routingPane = document.getElementById("pane-routing");
      if (routingPane && !document.getElementById("noCacheRoutingRow")) {
        var firstBox = routingPane.querySelector(".panel-box");
        if (firstBox) firstBox.insertAdjacentHTML("beforeend", extrasNoCacheMarkup());
      }
      if (typeof tabTitles !== "undefined" && tabTitles) {
        tabTitles.models = function () { return tr("模型与映射", "Models & Mapping"); };
      }
      if (typeof switchTab === "function" && !window.__extrasSwitchTabWrapped) {
        window.__extrasSwitchTabWrapped = true;
        var extrasOrigSwitchTab = switchTab;
        switchTab = function (tab) {
          extrasOrigSwitchTab(tab);
          if (tab === "models") {
            void loadModelMappings();
            void loadUpstreamModels();
          }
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
      const dialog = $("modelMappingDialog");
      $("addMappingBtn").onclick = () => window.editModelMapping();
      $("mappingTarget").onchange = refreshMappingPreview;
      $("mappingCustom").oninput = refreshMappingPreview;
      $("mappingCancel").onclick = $("mappingClose").onclick = () => dialog.close();
      dialog.oncancel = e => { if (mappingSaving) e.preventDefault(); };
      $("mappingForm").onsubmit = e => { e.preventDefault(); void saveMapping(); };
      $("mappingRemove").onclick = async () => {
        if (!editingModel || mappingSaving) return;
        dialog.close();
        const ok = await uiConfirm({
          title: tr("删除映射", "Delete mapping"),
          desc: tr("删除后将从对外模型列表移除这个模型。", "This removes the model from the public model list.") + " " + editingModel.id,
          okText: tr("删除", "Delete"), danger: true,
        });
        dialog.showModal();
        if (ok) await saveMapping(true);
      };
      $("resetModelsBtn").onclick = async () => {
        const ok = await uiConfirm({
          title: tr("恢复初始模型配置", "Restore initial model configuration"),
          desc: tr("当前模型列表会被五条初始配置替换。", "The current model list will be replaced by the five initial mappings."),
          okText: tr("恢复", "Restore"), danger: true,
        });
        if (!ok) return;
        try {
          const response = await api("/v1/admin/model-mappings", { method: "POST", body: JSON.stringify({ action: "reset" }) });
          applyModelMappings(response);
          await loadModelsCatalog();
          selectedModelIds.clear();
          notify(tr("已恢复初始模型配置", "Initial model configuration restored"));
        } catch (e) { notify(e.message, true); }
      };
      $("refreshUpstreamBtn").onclick = () => void loadUpstreamModels(true);
      $("refreshModelsBtn").onclick = () => void Promise.all([loadModelsCatalog(true), loadModelMappings(), loadUpstreamModels()]);

      const selectedRows = () => modelRows().filter(row => selectedModelIds.has(row.id));
      const saveSelectedState = async (enabled) => {
        const rows = selectedRows();
        if (!rows.length) {
          notify(tr("请先勾选模型。", "Select at least one model first."), true);
          return;
        }
        const ids = new Set(rows.map(row => row.id));
        await saveUserMappings(modelMappingsCache.map(item => ({ external: item.external, target: item.target, noCache: Boolean(item.noCache), enabled: ids.has(item.external) ? enabled : item.enabled !== false })));
        await loadModelMappings();
        renderModelsTable();
      };
      $("batchEnableBtn").onclick = async () => {
        const ok = await uiConfirm({ title: tr("批量启用模型", "Enable selected models"), desc: tr("确认启用已选模型？", "Enable the selected models?"), okText: tr("启用", "Enable") });
        if (ok) try { await saveSelectedState(true); notify(tr("已启用所选模型", "Selected models enabled")); } catch (e) { notify(e.message, true); }
      };
      $("batchDisableBtn").onclick = async () => {
        const ok = await uiConfirm({ title: tr("批量禁用模型", "Disable selected models"), desc: tr("确认禁用已选模型？", "Disable the selected models?"), okText: tr("禁用", "Disable"), danger: true });
        if (ok) try { await saveSelectedState(false); notify(tr("已禁用所选模型", "Selected models disabled")); } catch (e) { notify(e.message, true); }
      };
      $("batchDeleteBtn").onclick = async () => {
        const rows = selectedRows();
        if (!rows.length) return notify(tr("请先勾选模型。", "Select at least one model first."), true);
        const ok = await uiConfirm({ title: tr("批量删除映射", "Delete selected mappings"), desc: tr("确认删除已选模型？", "Delete the selected models?"), okText: tr("删除", "Delete"), danger: true });
        if (!ok) return;
        try {
          const ids = new Set(rows.map(row => row.id));
          await saveUserMappings(modelMappingsCache.filter(item => !ids.has(item.external))
            .map(item => ({ external: item.external, target: item.target, noCache: Boolean(item.noCache), enabled: item.enabled !== false })), tr("已删除所选映射", "Selected mappings deleted"));
          for (const id of ids) selectedModelIds.delete(id);
          renderModelsTable();
        } catch (e) { notify(e.message, true); }
      };
      renderUpstreamCatalogBlock();
      ensureOverviewCostCard();
      void loadModelMappings();
      void loadUpstreamModels();
      if ($("appShell") && $("appShell").style.display === "grid") void loadUsageCost();
    }
    injectDashboardExtras();
    ["langToggleBtn", "loginLangBtn"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("click", function () {
        setTimeout(function () {
          renderUsageCost();
          if (!$("refreshModelsBtn").disabled) $("refreshModelsBtn").textContent = tr("刷新目录", "Refresh Models");
          if (!$("refreshUpstreamBtn").disabled) $("refreshUpstreamBtn").textContent = tr("刷新上游目录", "Refresh Catalog");
          renderModelsTable();
          renderUpstreamCatalogBlock();
        }, 0);
      });
    });
`;
