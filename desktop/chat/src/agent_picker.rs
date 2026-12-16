use crate::choices::{ChoiceOption, ChoiceSelect, typed_entry};
use crate::icons;
use rune::{El, icon, row, text};
use rune_kit::{Combobox, ComboboxOption, ComboboxState, Kit, Menu, MenuItem, Placement};

pub struct AgentPicker<'a, S, M> {
    pub open: Option<M>,
    pub menu_mut: fn(&mut S) -> &mut Option<M>,
    pub model_menu: &'a ComboboxState,
    pub model_menu_mut: fn(&mut S) -> &mut ComboboxState,
    pub placement: Placement,
}

impl<S: 'static, M: Copy + PartialEq + 'static> AgentPicker<'_, S, M> {
    pub fn menu(
        &self,
        k: &Kit,
        layer: &mut Vec<El>,
        which: M,
        key: &str,
        select: &ChoiceSelect,
        choose: fn(&mut S, String),
    ) -> El {
        let open = self.open == Some(which);
        let menu_mut = self.menu_mut;
        let model_menu_mut = self.model_menu_mut;
        let mut trigger = choice_trigger(k, key, select, open);
        if !select.disabled {
            trigger = trigger.on_press(move |s: &mut S| {
                model_menu_mut(s).close();
                *menu_mut(s) = (!open).then_some(which);
            });
        }
        let mut menu = Menu::new(format!("{key}-menu"))
            .trigger(trigger)
            .open(open)
            .placement(self.placement)
            .min_width(220.0)
            .on_close(move |s: &mut S| *menu_mut(s) = None);
        for option in &select.options {
            let value = option.value.clone();
            let mut item = MenuItem::new(option.label.clone())
                .checked(option.value == select.value)
                .disabled(option.disabled)
                .on_select(move |s: &mut S| {
                    *menu_mut(s) = None;
                    choose(s, value.clone());
                });
            if let Some(d) = &option.description {
                item = item.description(d.clone());
            }
            menu = menu.item(item);
        }
        if let Some(warning) = &select.warning {
            menu = menu.separator().group_label(warning.clone());
        }
        if let Some(note) = &select.note {
            menu = menu.separator().group_label(note.clone());
        }
        menu.build(k, layer)
    }

    pub fn model(
        &self,
        k: &Kit,
        layer: &mut Vec<El>,
        key: &str,
        select: &ChoiceSelect,
        choose: fn(&mut S, String),
    ) -> El {
        let mut options: Vec<ComboboxOption> = select
            .options
            .iter()
            .map(|o| ComboboxOption {
                id: o.value.clone(),
                label: o.label.clone(),
                detail: model_detail(o),
                disabled: o.disabled,
            })
            .collect();
        if let Some(typed) = typed_entry(&self.model_menu.search().text, select) {
            options.push(ComboboxOption::new(typed.value, typed.label));
        }
        let trigger = choice_trigger(k, key, select, self.model_menu.is_open());
        Combobox::new(
            format!("{key}-menu"),
            self.model_menu,
            &options,
            self.model_menu_mut,
        )
        .label(select.name.clone())
        .current(Some(select.value.as_str()))
        .search_placeholder(if select.reading {
            "Reading the models…"
        } else {
            "Search or type a model id"
        })
        .empty_message(select.note.clone().unwrap_or_else(|| "No models".into()))
        .placement(self.placement)
        .width(300.0)
        .disabled(select.disabled)
        .trigger(trigger)
        .on_choose(move |s: &mut S, id: &str, _| choose(s, id.to_string()))
        .build(k, layer)
    }
}

fn choice_trigger(k: &Kit, key: &str, select: &ChoiceSelect, open: bool) -> El {
    let ink = if select.disabled {
        k.c.text_faint
    } else if open {
        k.c.text_strong
    } else {
        k.c.text_muted
    };
    row()
        .key(key.to_string())
        .role("button")
        .label(select.name.clone())
        .help(select.name.clone())
        .focusable(!select.disabled)
        .disabled(select.disabled)
        .expanded(open)
        .gap(3.0)
        .center_y()
        .h(28.0)
        .pl(8.0)
        .pr(5.0)
        .radius(8.0)
        .min_w(0.0)
        .shrink()
        .fill(if open {
            k.c.layer_03
        } else {
            rune::Color::TRANSPARENT
        })
        .hover(if select.disabled {
            rune::Color::TRANSPARENT
        } else {
            k.c.hover
        })
        .hover_group()
        .child(
            text(
                select
                    .label
                    .strip_prefix("Default · ")
                    .unwrap_or(&select.label)
                    .to_string(),
            )
            .font(k.ty.text_xsmall_medium)
            .color(ink)
            .group_color(if select.disabled {
                ink
            } else {
                k.c.text_strong
            })
            .truncate()
            .shrink()
            .a11y_hidden(),
        )
        .children(
            (!select.disabled).then(|| icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_faint)),
        )
}

fn model_detail(option: &ChoiceOption) -> String {
    let id = &option.value;
    let hidden = !id.is_empty() && !option.label.to_lowercase().contains(&id.to_lowercase());
    match (&option.description, hidden) {
        (Some(d), true) => format!("{d} · {id}"),
        (Some(d), false) => d.clone(),
        (None, true) => id.clone(),
        (None, false) => String::new(),
    }
}
