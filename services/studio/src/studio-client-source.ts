// Этап 13.4: клиентский скрипт Studio UI (внешний self-скрипт, без eval/inline).
// Оживляет hot reload предпросмотра, сохранение правок через /api/edit и diff кадров.

export const STUDIO_CLIENT_PATH = "/studio/studio-client.js";

export const STUDIO_CLIENT_JS = `(function () {
  "use strict";
  var root = document.querySelector("[data-studio-root]");
  if (!root) return;

  var state = {
    revision: root.getAttribute("data-current-revision") || "",
    pollUrl: root.getAttribute("data-poll-url") || "",
    stateUrl: root.getAttribute("data-state-url") || "",
    editUrl: root.getAttribute("data-edit-url") || "",
    assistantUrl: root.getAttribute("data-assistant-url") || "",
    publishUrl: root.getAttribute("data-publish-url") || "",
    exportProjectUrl: root.getAttribute("data-export-project-url") || "",
    diffUrl: root.getAttribute("data-diff-url") || "",
    logicRegressionUrl: root.getAttribute("data-logic-regression-url") || "",
    intervalMs: Number(root.getAttribute("data-interval-ms") || "1000"),
  };

  function statusText(message, isError) {
    var nodes = document.querySelectorAll("[data-studio-status]");
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].textContent = message;
      nodes[i].setAttribute("data-error", isError ? "true" : "false");
    }
  }

  function cacheBust(url, revision) {
    if (!url) return url;
    var clean = url.split("?")[0];
    return clean + "?rev=" + encodeURIComponent(revision);
  }

  function applyRevision(revision) {
    if (!revision || revision === state.revision) return;
    state.revision = revision;
    root.setAttribute("data-current-revision", revision);
    var badges = document.querySelectorAll("[data-revision-badge]");
    for (var i = 0; i < badges.length; i++) badges[i].textContent = revision.slice(0, 12);
    var images = document.querySelectorAll("img[data-hot-preview]");
    for (var j = 0; j < images.length; j++) {
      var image = images[j];
      var base = image.getAttribute("data-base-url");
      if (base) image.setAttribute("src", cacheBust(base, revision));
    }
    var frames = document.querySelectorAll("iframe[data-preview-frame]");
    for (var k = 0; k < frames.length; k++) {
      var frame = frames[k];
      var frameSrc = frame.getAttribute("data-base-src");
      if (frameSrc) frame.setAttribute("src", cacheBust(frameSrc, revision));
    }
  }

  function numberValue(form, name) {
    var element = form.elements.namedItem(name);
    if (!element) return undefined;
    var raw = String(element.value || "").trim();
    if (raw === "") return undefined;
    var value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  function stringValue(form, name) {
    var element = form.elements.namedItem(name);
    if (!element || typeof element === "undefined" || element === null) return undefined;
    return String(element.value || "");
  }

  function buildEdit(form) {
    var type = form.getAttribute("data-edit-type");
    var dataset = form.dataset || {};
    if (type === "palette-color") {
      return {
        type: type,
        paletteId: dataset.paletteId,
        line: Number(dataset.line),
        index: Number(dataset.index),
        color: stringValue(form, "color"),
      };
    }
    if (type === "sprite-properties") {
      var properties = {};
      var paletteId = stringValue(form, "paletteId");
      var originalPalette = dataset.currentPalette || "";
      if (paletteId !== undefined && paletteId !== originalPalette) {
        properties.paletteId = paletteId === "" ? null : paletteId;
      }
      var width = numberValue(form, "width");
      if (width !== undefined) properties.width = width;
      var height = numberValue(form, "height");
      if (height !== undefined) properties.height = height;
      var animations = stringValue(form, "animations");
      if (animations !== undefined) {
        properties.animations = animations
          .split(",")
          .map(function (value) { return value.trim(); })
          .filter(function (value) { return value.length > 0; });
      }
      return { type: type, spriteId: dataset.spriteId, properties: properties };
    }
    if (type === "sprite-frame") {
      return {
        type: type,
        spriteId: dataset.spriteId,
        frameId: dataset.frameId,
        x: numberValue(form, "x"),
        y: numberValue(form, "y"),
        width: numberValue(form, "width"),
        height: numberValue(form, "height"),
        originX: numberValue(form, "originX"),
        originY: numberValue(form, "originY"),
      };
    }
    if (type === "sprite-animation-duration") {
      return {
        type: type,
        spriteId: dataset.spriteId,
        animation: dataset.animation,
        frameIndex: Number(dataset.frameIndex),
        durationMs: numberValue(form, "durationMs"),
      };
    }
    if (type === "level-cell") {
      return {
        type: type,
        levelId: dataset.levelId,
        layerIndex: numberValue(form, "layerIndex"),
        x: numberValue(form, "x"),
        y: numberValue(form, "y"),
        word: numberValue(form, "word"),
      };
    }
    if (type === "level-tile-pixel") {
      return {
        type: type,
        levelId: dataset.levelId,
        tileIndex: numberValue(form, "tileIndex"),
        x: numberValue(form, "x"),
        y: numberValue(form, "y"),
        colorIndex: numberValue(form, "colorIndex"),
      };
    }
    if (type === "level-palette-color") {
      return {
        type: type,
        levelId: dataset.levelId,
        line: Number(dataset.line),
        index: Number(dataset.index),
        color: stringValue(form, "color"),
      };
    }
    if (type === "level-spawn") {
      return {
        type: type,
        levelId: dataset.levelId,
        x: numberValue(form, "x"),
        y: numberValue(form, "y"),
      };
    }
    if (type === "track-title") {
      var title = stringValue(form, "title");
      return { type: type, trackId: dataset.trackId, title: title === "" ? null : title };
    }
    if (type === "track-loop") {
      var loopRaw = stringValue(form, "loop");
      var loop = loopRaw === "" || loopRaw === undefined ? null : loopRaw === "true";
      return { type: type, trackId: dataset.trackId, loop: loop };
    }
    if (type === "track-duration") {
      var duration = numberValue(form, "durationSeconds");
      return {
        type: type,
        trackId: dataset.trackId,
        durationSeconds: duration === undefined ? null : duration,
      };
    }
    if (type === "text-value") {
      var textValue = stringValue(form, "text");
      return {
        type: type,
        textId: dataset.textId,
        text: textValue === undefined ? "" : textValue,
      };
    }
    if (type === "binding-set") {
      var bindingIdField = stringValue(form, "bindingId");
      var bindingId = bindingIdField && bindingIdField.length > 0 ? bindingIdField : dataset.bindingId;
      var descriptionValue = stringValue(form, "description");
      var bindingEdit = {
        type: type,
        bindingId: bindingId,
        kind: stringValue(form, "kind"),
        targetId: stringValue(form, "targetId"),
        sourceId: stringValue(form, "sourceId"),
      };
      if (descriptionValue) bindingEdit.description = descriptionValue;
      return bindingEdit;
    }
    if (type === "binding-remove") {
      return { type: type, bindingId: dataset.bindingId };
    }
    if (type === "logic-mission-variable") {
      var variableName = dataset.name || stringValue(form, "name") || "";
      var rawVariable = stringValue(form, "value");
      var variableValue =
        rawVariable === undefined || rawVariable.trim() === "" ? null : Number(rawVariable);
      if (variableValue !== null && !Number.isFinite(variableValue)) return null;
      return {
        type: type,
        missionId: dataset.missionId,
        name: variableName,
        value: variableValue,
      };
    }
    if (type === "logic-objective-amount") {
      return {
        type: type,
        missionId: dataset.missionId,
        objectiveId: dataset.objectiveId,
        amount: numberValue(form, "amount"),
      };
    }
    if (type === "logic-condition-number") {
      return {
        type: type,
        missionId: dataset.missionId,
        outcome: dataset.outcome,
        conditionKind: dataset.conditionKind,
        value: numberValue(form, "value"),
      };
    }
    if (type === "logic-resource") {
      var rawResource = stringValue(form, "value");
      var resourceValue =
        rawResource === undefined || rawResource.trim() === "" ? null : Number(rawResource);
      if (resourceValue !== null && !Number.isFinite(resourceValue)) return null;
      return {
        type: type,
        resourceId: dataset.resourceId,
        field: dataset.field,
        value: resourceValue,
      };
    }
    if (type === "logic-type-stat") {
      var rawStat = stringValue(form, "value");
      var statValue =
        rawStat === undefined || rawStat.trim() === "" ? null : Number(rawStat);
      if (statValue !== null && !Number.isFinite(statValue)) return null;
      var statEdit = {
        type: type,
        kind: dataset.kind,
        typeId: dataset.typeId,
        field: dataset.field,
        value: statValue,
      };
      if (dataset.resource) statEdit.resource = dataset.resource;
      return statEdit;
    }
    if (type === "logic-script-value") {
      var scriptField = dataset.field;
      var scriptValue =
        scriptField === "text" ? stringValue(form, "value") : numberValue(form, "value");
      return {
        type: type,
        missionId: dataset.missionId,
        scriptId: dataset.scriptId,
        actionIndex: Number(dataset.actionIndex),
        field: scriptField,
        value: scriptValue,
      };
    }
    if (type === "logic-override-set") {
      var overrideCode = stringValue(form, "code");
      if (overrideCode === undefined || overrideCode.trim().length === 0) return null;
      return {
        type: type,
        targetId: dataset.targetId,
        code: overrideCode,
      };
    }
    if (type === "logic-override-remove") {
      return { type: type, targetId: dataset.targetId };
    }
    return null;
  }

  function renderLogicRegression(report) {
    var container = document.querySelector("[data-logic-regression-result]");
    if (!container) return;
    container.replaceChildren();
    if (!report) {
      var empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "Отчёт регрессии недоступен.";
      container.appendChild(empty);
      return;
    }
    var summary = document.createElement("p");
    summary.textContent =
      "Регрессия: " + (report.ok ? "ok" : "fail") +
      " · сценариев: " + String((report.scenarios || []).length) +
      " · регрессий: " + String(Number(report.regressions || 0)) +
      " · изменений: " + String(Number(report.changed || 0)) +
      (report.error ? " — " + String(report.error) : "");
    summary.className = report.ok ? "muted" : "";
    container.appendChild(summary);
    var list = document.createElement("ul");
    var scenarios = Array.isArray(report.scenarios) ? report.scenarios : [];
    for (var i = 0; i < scenarios.length; i++) {
      var scenario = scenarios[i] || {};
      var item = document.createElement("li");
      var text =
        String(scenario.id || "") + ": " + String(scenario.status || "") +
        " (до: " + (scenario.beforePassed ? "pass" : "fail") +
        ", после: " + (scenario.afterPassed ? "pass" : "fail") + ")";
      if (scenario.error) text += " — " + String(scenario.error);
      item.textContent = text;
      var checkpoints = Array.isArray(scenario.checkpoints) ? scenario.checkpoints : [];
      if (checkpoints.length > 0) {
        var nested = document.createElement("ul");
        for (var j = 0; j < checkpoints.length; j++) {
          var checkpoint = checkpoints[j] || {};
          var checkpointItem = document.createElement("li");
          var checkpointText =
            (checkpoint.id || ("frame " + String(checkpoint.frame))) +
            ": " + (checkpoint.changed ? "изменено" : "без изменений") +
            " · до " + String(checkpoint.beforeDigest || "").slice(0, 8) +
            " → после " + String(checkpoint.afterDigest || "").slice(0, 8);
          if (Array.isArray(checkpoint.afterMismatches) && checkpoint.afterMismatches.length > 0) {
            checkpointText += " · " + checkpoint.afterMismatches.slice(0, 3).join("; ");
          }
          if (Array.isArray(checkpoint.changes) && checkpoint.changes.length > 0) {
            checkpointText += " · " + checkpoint.changes.slice(0, 4).map(function (change) {
              return String(change.path || "") + ": " +
                String(change.before === undefined ? "∅" : change.before) + " → " +
                String(change.after === undefined ? "∅" : change.after);
            }).join("; ");
          }
          checkpointItem.textContent = checkpointText;
          nested.appendChild(checkpointItem);
        }
        item.appendChild(nested);
      }
      list.appendChild(item);
    }
    if (scenarios.length > 0) container.appendChild(list);
    var warnings = Array.isArray(report.warnings) ? report.warnings : [];
    if (warnings.length > 0) {
      var warningText = document.createElement("p");
      warningText.className = "muted";
      warningText.textContent = "Предупреждения: " + warnings.join("; ");
      container.appendChild(warningText);
    }
  }

  function submitEdit(form) {
    var edit = buildEdit(form);
    if (!edit) return;
    statusText("Сохранение…", false);
    fetch(state.editUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ edit: edit }),
    })
      .then(function (response) {
        return response.json().then(function (payload) {
          return { ok: response.ok, payload: payload };
        });
      })
      .then(function (result) {
        if (!result.ok) {
          var message = result.payload && result.payload.error ? result.payload.error : "Ошибка сохранения";
          statusText(message, true);
          return;
        }
        var payload = result.payload || {};
        if (payload.revision) applyRevision(payload.revision);
        if (payload.logicRegression) renderLogicRegression(payload.logicRegression);
        else if (payload.logicRegressionError) {
          renderLogicRegression({ ok: false, error: String(payload.logicRegressionError), scenarios: [] });
        }
        statusText("Сохранено: " + (payload.layerId || edit.type), false);
      })
      .catch(function (error) {
        statusText("Ошибка сети: " + (error && error.message ? error.message : String(error)), true);
      });
  }

  function renderAssistantResult(payload) {
    var container = document.querySelector("[data-assistant-result]");
    if (!container) return;
    container.replaceChildren();
    var message = document.createElement("p");
    message.textContent = payload.message || "";
    container.appendChild(message);
    var summary = document.createElement("p");
    summary.className = "muted";
    var headless = payload.headless || {};
    var finalRun = headless.final || {};
    summary.textContent =
      "Принято: " + Number(payload.accepted || 0) +
      ", отклонено: " + Number(payload.rejected || 0) +
      ", headless: " + (finalRun.ok ? "ok" : "fail") +
      " (" + Number(finalRun.framesRun || 0) + " кадров, digest " +
      String(finalRun.digest || "").slice(0, 12) + ")" +
      (payload.applied ? " — сохранено в project.json" : " — не сохранено");
    container.appendChild(summary);
    var actions = Array.isArray(payload.actions) ? payload.actions : [];
    if (actions.length > 0) {
      var list = document.createElement("ul");
      for (var i = 0; i < actions.length; i++) {
        var entry = actions[i] || {};
        var item = document.createElement("li");
        var text = "#" + (Number(entry.index || 0) + 1) + " " + String(entry.kind || "") +
          ": " + (entry.status === "accepted" ? "принято" : "отклонено");
        if (entry.reason) text += " — " + String(entry.reason);
        if (entry.rationale) text += " (" + String(entry.rationale) + ")";
        item.textContent = text;
        list.appendChild(item);
      }
      container.appendChild(list);
    }
  }

  function renderPublishResult(lines) {
    var container = document.querySelector("[data-publish-result]");
    if (!container) return;
    container.replaceChildren();
    for (var i = 0; i < lines.length; i++) {
      var entry = lines[i] || {};
      var paragraph = document.createElement("p");
      if (entry.href) {
        var link = document.createElement("a");
        link.setAttribute("href", entry.href);
        link.textContent = entry.text || entry.href;
        if (entry.newTab) {
          link.setAttribute("target", "_blank");
          link.setAttribute("rel", "noopener");
        }
        if (entry.download) link.setAttribute("download", entry.download);
        paragraph.appendChild(link);
        if (entry.suffix) paragraph.appendChild(document.createTextNode(" " + entry.suffix));
      } else {
        paragraph.textContent = entry.text || "";
      }
      if (entry.muted) paragraph.className = "muted";
      container.appendChild(paragraph);
    }
  }

  function submitPublish(form) {
    if (!state.publishUrl) return;
    var mode = stringValue(form, "mode") || "remake-project";
    statusText("Сборка и публикация…", false);
    fetch(state.publishUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: mode }),
    })
      .then(function (response) {
        return response.json().then(function (payload) {
          return { ok: response.ok, payload: payload };
        });
      })
      .then(function (result) {
        var payload = result.payload || {};
        if (!result.ok) {
          var errorText = payload.error ? payload.error : "Ошибка публикации";
          statusText(errorText, true);
          renderPublishResult([{ text: errorText }]);
          return;
        }
        if (payload.revision) applyRevision(payload.revision);
        var output = payload.output || {};
        var lines = [];
        if (output.url) {
          lines.push({ href: output.url, newTab: true, text: "Открыть опубликованную игру: " + output.url });
        }
        if (output.indexPath) {
          lines.push({ text: "Сборка: " + output.indexPath, muted: true });
        }
        var legal = output.legal || (payload.manifest && payload.manifest.legal) || null;
        if (legal) {
          lines.push({
            text: "Правовой контур: " + String(legal.publication || "") + " (" + String(legal.scope || "") + ") — " + String(legal.notice || ""),
            muted: true,
          });
        }
        var warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
        lines.push({
          text: "Предупреждений: " + warnings.length + (warnings.length > 0 ? " — " + warnings.slice(0, 3).join("; ") : ""),
          muted: true,
        });
        renderPublishResult(lines);
        statusText("Опубликовано: " + (output.url || "сборка обновлена"), false);
      })
      .catch(function (error) {
        statusText("Ошибка сети публикации: " + (error && error.message ? error.message : String(error)), true);
      });
  }

  function submitExportProject() {
    if (!state.exportProjectUrl) return;
    statusText("Экспорт проекта…", false);
    fetch(state.exportProjectUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
      .then(function (response) {
        return response.json().then(function (payload) {
          return { ok: response.ok, payload: payload };
        });
      })
      .then(function (result) {
        var payload = result.payload || {};
        if (!result.ok) {
          var errorText = payload.error ? payload.error : "Ошибка экспорта проекта";
          statusText(errorText, true);
          renderPublishResult([{ text: errorText }]);
          return;
        }
        if (payload.revision) applyRevision(payload.revision);
        var info = payload.export || {};
        var lines = [
          {
            text: "Экспорт проекта: " + String(info.path || "") +
              " (" + Number(info.layers || 0) + " слоёв, " + Number(info.changes || 0) + " изменений)",
          },
        ];
        if (info.url) {
          lines.push({
            href: info.url,
            download: "project-export.json",
            newTab: true,
            text: "Скачать JSON-слои",
            suffix: "· " + Number(info.bytes || 0) + " байт, sha256 " + String(info.sha256 || "").slice(0, 12),
          });
        }
        renderPublishResult(lines);
        statusText("Проект экспортирован", false);
      })
      .catch(function (error) {
        statusText("Ошибка сети экспорта: " + (error && error.message ? error.message : String(error)), true);
      });
  }

  function submitAssistant(form) {
    var prompt = stringValue(form, "prompt");
    if (prompt === undefined || prompt.trim().length === 0) {
      statusText("Введите запрос для ассистента", true);
      return;
    }
    statusText("Ассистент готовит предложение и проверяет headless-прогоном…", false);
    fetch(state.assistantUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: prompt, apply: true }),
    })
      .then(function (response) {
        return response.json().then(function (payload) {
          return { ok: response.ok, payload: payload };
        });
      })
      .then(function (result) {
        var payload = result.payload || {};
        if (!result.ok) {
          var errorText = payload.error ? payload.error : "Ошибка ассистента";
          statusText(errorText, true);
          renderAssistantResult({ message: errorText, accepted: 0, rejected: 0, actions: [], headless: {} });
          return;
        }
        if (payload.revision) applyRevision(payload.revision);
        renderAssistantResult(payload);
        statusText(
          "Ассистент: принято " + Number(payload.accepted || 0) +
            ", отклонено " + Number(payload.rejected || 0),
          false,
        );
      })
      .catch(function (error) {
        statusText("Ошибка сети ассистента: " + (error && error.message ? error.message : String(error)), true);
      });
  }

  function submitLogicRegression(form) {
    if (!state.logicRegressionUrl) return;
    var scenarioId = stringValue(form, "scenarioId") || "";
    var body = scenarioId ? { scenarioIds: [scenarioId] } : {};
    statusText("Регрессия открытой логики…", false);
    fetch(state.logicRegressionUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(function (response) {
        return response.json().then(function (payload) {
          return { ok: response.ok, payload: payload };
        });
      })
      .then(function (result) {
        var payload = result.payload || {};
        if (!result.ok) {
          var errorText = payload.error ? payload.error : "Ошибка регрессии";
          statusText(errorText, true);
          return;
        }
        renderLogicRegression(payload.report);
        statusText("Регрессия выполнена", false);
      })
      .catch(function (error) {
        statusText("Ошибка сети регрессии: " + (error && error.message ? error.message : String(error)), true);
      });
  }

  document.addEventListener("submit", function (event) {
    var target = event.target;
    if (!target || !target.matches) return;
    if (target.matches("form[data-publish-form]")) {
      event.preventDefault();
      submitPublish(target);
      return;
    }
    if (target.matches("form[data-export-project-form]")) {
      event.preventDefault();
      submitExportProject();
      return;
    }
    if (target.matches("form[data-assistant-form]")) {
      event.preventDefault();
      submitAssistant(target);
      return;
    }
    if (target.matches("form[data-logic-regression-form]")) {
      event.preventDefault();
      submitLogicRegression(target);
      return;
    }
    if (target.matches("form[data-edit-type]")) {
      event.preventDefault();
      submitEdit(target);
      return;
    }
    if (target.matches("form[data-diff-form]")) {
      event.preventDefault();
      var left = stringValue(target, "left") || "";
      var right = stringValue(target, "right") || "";
      if (!left || !right) {
        statusText("Выберите два PNG-кадра для diff", true);
        return;
      }
      var url = state.diffUrl + "?left=" + encodeURIComponent(left) + "&right=" + encodeURIComponent(right);
      fetch(url, { cache: "no-store" })
        .then(function (response) { return response.json().then(function (data) { return { ok: response.ok, data: data }; }); })
        .then(function (result) {
          var container = document.querySelector("[data-diff-result]");
          if (!container) return;
          if (!result.ok) {
            statusText((result.data && result.data.error) || "Ошибка diff", true);
            return;
          }
          var data = result.data;
          var stats = data.stats || {};
          var summary = document.createElement("p");
          summary.setAttribute("data-diff-summary", "true");
          summary.textContent =
            (stats.equal ? "Кадры совпадают" : "Отличий: " + stats.differingPixels + " / " + stats.totalPixels) +
            " (ratio " + Number(stats.differingRatio || 0).toFixed(4) + ", max Δ " + stats.maxChannelDelta + ")";
          function makeFigure(caption, src, marker) {
            var figure = document.createElement("figure");
            var figcaption = document.createElement("figcaption");
            figcaption.textContent = caption;
            var img = document.createElement("img");
            img.className = "preview";
            img.alt = caption;
            img.setAttribute("src", src || "");
            img.setAttribute(marker, "true");
            figure.appendChild(figcaption);
            figure.appendChild(img);
            return figure;
          }
          var compare = document.createElement("div");
          compare.className = "frame-compare";
          compare.appendChild(makeFigure(left, data.leftDataUrl, "data-diff-left"));
          compare.appendChild(makeFigure(right, data.rightDataUrl, "data-diff-right"));
          compare.appendChild(makeFigure("diff", data.diffDataUrl, "data-diff-result"));
          container.replaceChildren(summary, compare);
        })
        .catch(function (error) {
          statusText("Ошибка diff: " + (error && error.message ? error.message : String(error)), true);
        });
    }
  });

  function poll() {
    if (!state.pollUrl || !state.revision) return;
    fetch(state.pollUrl, { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (payload) {
        if (!payload || !payload.revision) return;
        if (payload.revision !== state.revision) {
          applyRevision(payload.revision);
          statusText("Файлы изменились — предпросмотр горячо перезагружен (" + payload.revision.slice(0, 12) + ")", false);
        }
      })
      .catch(function () {});
  }

  if (state.pollUrl && state.revision && state.intervalMs >= 200) {
    setInterval(poll, state.intervalMs);
  }
})();
`;
