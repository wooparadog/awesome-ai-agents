-- The hover popup: one table of sessions per machine, divided by tmux session and
-- all sharing the same columns, then today's usage per agent. Columns are measured
-- from the rendered text rather than padded with spaces, so they line up with any
-- font and any project name.

local wibox = require("wibox")
local awful = require("awful")
local naughty = require("naughty")
local beautiful = require("beautiful")

local base = (...):match("(.-)[^%.]+$")
local format = require(base .. "format")

local MARKER = { asking = "?", busy = "●", done = "✓", idle = "·", unconfirmed = "·" }
local PLACEMENT = { top_middle = "top", bottom_middle = "bottom", middle = "centered" }

-- `limit` is the widest a column may get, as a share of the popup.
local COLUMNS = {
  { key = "marker", align = "center" },
  -- The tmux window, which only means something below its tmux session.
  { key = "window", align = "right", dim = true, optional = true },
  { key = "label", limit = 0.3 },
  -- Left out when no session has a name, as the label is the project then.
  { key = "project", limit = 0.24, dim = true, optional = true },
  { key = "status" },
  { key = "age", align = "right", dim = true },
  { key = "model", limit = 0.25, dim = true },
  { key = "tokens", align = "right" },
}

local function escape(text)
  return (tostring(text):gsub("&", "&amp;"):gsub("<", "&lt;"):gsub(">", "&gt;"))
end

local function dpi(value, s)
  return require("beautiful.xresources").apply_dpi(value, s)
end

-- opts: colors, preset, max_width, usage_of(session)
local function new(opts)
  local colors, preset = opts.colors, opts.preset or {}
  local api, box, box_screen = {}, nil, nil

  local function textbox(text, style)
    style = style or {}
    local markup = escape(text)
    if style.color then
      markup = string.format("<span foreground='%s'>%s</span>", style.color, markup)
    end
    if style.bold then
      markup = "<b>" .. markup .. "</b>"
    end
    local widget = wibox.widget.textbox()
    widget:set_font(preset.font or beautiful.notification_font or beautiful.font)
    widget:set_markup(markup)
    widget:set_ellipsize(style.ellipsize or "end")
    -- AwesomeWM 4.3 only knows this property as `align`.
    local set_align = widget.set_halign or widget.set_align
    set_align(widget, style.align or "left")
    return widget
  end

  local function horizontal(spacing, ...)
    local layout = wibox.layout.fixed.horizontal(...)
    layout:set_spacing(spacing)
    return layout
  end

  local function state_color(state)
    return state == "asking" and colors.asking
      or state == "busy" and colors.busy
      or state == "done" and colors.done
      or colors.dim
  end

  local function build(snap, s)
    local view = format.view(snap, opts.usage_of)
    local padding = dpi(16, s)
    local max_width = math.min(opts.max_width or preset.max_width or dpi(1000, s), math.floor(s.workarea.width * 0.8))
    local max_inner = math.max(1, max_width - 2 * padding)
    local gap = dpi(14, s)

    local columns = {}
    for _, column in ipairs(COLUMNS) do
      local used = not column.optional
      for _, group in ipairs(view.groups) do
        for _, row in ipairs(group.rows) do
          used = used or row[column.key] ~= ""
        end
      end
      if used then
        columns[#columns + 1] = column
      end
    end

    -- Create every cell first: a column is as wide as its widest cell in any
    -- group.
    local widths, line_height, tables = {}, 0, {}
    for g, group in ipairs(view.groups) do
      tables[g] = {}
      for _, row in ipairs(group.rows) do
        local cells = {}
        for c, column in ipairs(columns) do
          -- "done" is the common case; its marker is enough color.
          local colored = column.key == "marker" or column.key == "status" and row.state ~= "done"
          local dim = column.dim or column.key == "status"
          local text = row[column.key]
          if column.key == "marker" then
            text = MARKER[row.state] or "·"
          end
          cells[c] = textbox(text, {
            align = column.align,
            -- The end of a long folder name is the part that identifies it.
            ellipsize = (column.key == "project" or column.key == "label" and not row.named) and "start" or "end",
            color = colored and state_color(row.state) or dim and colors.dim or nil,
          })
          local w, h = cells[c]:get_preferred_size(s)
          widths[c] = math.min(math.max(widths[c] or 0, w), math.floor(max_inner * (column.limit or 1)))
          line_height = math.max(line_height, h)
        end
        tables[g][row] = cells
      end
    end

    local table_width = (#columns - 1) * gap
    for _, width in pairs(widths) do
      table_width = table_width + width
    end

    local function table_row(cells)
      local line = horizontal(gap)
      for c, cell in ipairs(cells) do
        -- The fixed height keeps a long name on one line, ellipsized.
        line:add(wibox.container.constraint(cell, "exact", widths[c], line_height))
      end
      return line
    end

    -- Lines with something at both ends stretch to the common width, which is
    -- only known once everything has been measured.
    local inner, stretched = #view.groups > 0 and table_width or 0, {}
    local function split(left, right)
      local line = wibox.layout.align.horizontal(left, nil, right)
      local context = { dpi = s.dpi, screen = s }
      local left_width = left:fit(context, max_inner, s.geometry.height)
      local right_width = right:fit(context, max_inner, s.geometry.height)
      inner = math.max(inner, left_width + 2 * gap + right_width)
      stretched[#stretched + 1] = line
      return line
    end
    local function rule()
      local line = wibox.widget.separator({ orientation = "horizontal", thickness = 1, color = colors.dim })
      line:set_opacity(0.35)
      line:set_forced_height(1)
      stretched[#stretched + 1] = line
      return line
    end

    local function lines()
      local layout = wibox.layout.fixed.vertical()
      layout:set_spacing(dpi(4, s))
      return layout
    end

    local summary = horizontal(gap)
    for _, state in ipairs({ "asking", "busy", "done" }) do
      if (snap[state] or 0) > 0 then
        summary:add(textbox(snap[state] .. " " .. format.STATE_LABEL[state], { color = state_color(state) }))
      end
    end

    local body = wibox.layout.fixed.vertical()
    body:set_spacing(dpi(10, s))
    body:add(split(textbox("AI agents", { bold = true }), summary))
    body:add(rule())
    if #view.groups == 0 then
      body:add(textbox("no agents running", { color = colors.dim }))
    end
    -- Rows are added once the common width is known.
    local sections = {}
    for g, group in ipairs(view.groups) do
      local section = lines()
      section:add(
        split(
          horizontal(gap, textbox(group.label, { bold = true }), textbox(group.sessions, { color = colors.dim })),
          textbox(group.tokens, { color = colors.dim })
        )
      )
      sections[g] = section
      body:add(section)
    end
    if #view.today > 0 then
      body:add(rule())
      local section = lines()
      for _, agent in ipairs(view.today) do
        section:add(split(textbox(agent.label .. " today"), textbox(agent.usage, { color = colors.dim })))
      end
      if view.total then
        section:add(split(textbox("total today", { bold = true }), textbox(view.total, { bold = true })))
      end
      body:add(section)
    end
    for _, note in ipairs(view.notes) do
      body:add(textbox(note.text, { color = note.urgent and colors.asking or colors.dim }))
    end

    inner = math.min(inner, max_inner)
    -- The project, or the label without one, takes the slack or gives way when there
    -- is not enough room, so the token column always ends at the right edge.
    local flexible
    for c, column in ipairs(columns) do
      if column.key == "label" or column.key == "project" then
        flexible = c
      end
    end
    if widths[flexible] then
      widths[flexible] = math.max(0, widths[flexible] + inner - table_width)
    end
    for g, section in ipairs(sections) do
      for _, part in ipairs(view.groups[g].sections) do
        if part.label then
          local heading = textbox(part.label, { color = colors.dim, bold = true })
          section:add(wibox.container.margin(heading, 0, 0, dpi(4, s), 0))
        end
        for _, row in ipairs(part.rows) do
          section:add(table_row(tables[g][row]))
        end
      end
    end
    for _, line in ipairs(stretched) do
      line:set_forced_width(inner)
    end
    return wibox.container.margin(body, padding, padding, padding, padding)
  end

  function api.visible()
    return box ~= nil
  end

  function api.update(snap)
    if box then
      box:set_widget(build(snap, box_screen))
    end
  end

  function api.show(snap)
    if box then
      return
    end
    local s = awful.screen.focused()
    local position = preset.position or naughty.config.defaults.position or "top_right"
    local place = awful.placement[PLACEMENT[position] or position] or awful.placement.top_right
    box_screen = s
    box = awful.popup({
      widget = build(snap, s),
      screen = s,
      ontop = true,
      visible = true,
      type = "notification",
      bg = preset.bg or beautiful.notification_bg or beautiful.bg_normal,
      fg = preset.fg or beautiful.notification_fg or beautiful.fg_normal,
      border_color = preset.border_color or beautiful.notification_border_color or beautiful.border_color,
      border_width = preset.border_width or beautiful.notification_border_width or dpi(1, s),
      shape = preset.shape or beautiful.notification_shape,
      opacity = preset.opacity or beautiful.notification_opacity,
      placement = function(d)
        place(d, { honor_workarea = true, margins = naughty.config.padding or dpi(4, s) })
      end,
    })
  end

  function api.hide()
    if box then
      box.visible = false
      box = nil
    end
  end

  return api
end

return new
