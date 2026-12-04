# Device list: icon strip, pin and auto-hide

The device list on the left (tablet and desktop) has a narrow **icon strip** next to it and a
**pin** button in its header. On phones the device list stays the slide-in drawer opened with the
**Devices** button, showing every device as before.

## Icon strip

Buttons from top to bottom, each with its label written bottom-to-top and a count under it:

| Button  | Lists                                 | Count              |
| ------- | ------------------------------------- | ------------------ |
| Devices | every device in its group (as before) | devices            |
| Web UI  | web connections (device web pages)    | web connections    |
| RDP     | RDP connections                       | RDP connections    |
| VNC     | VNC connections                       | VNC connections    |
| SSH     | SSH connections                       | SSH connections    |
| Telnet  | Telnet connections                    | Telnet connections |

- **Devices** works as before: click a device to get the connect menu (all its connections,
  Services, Edit device).
- The other buttons list **one row per connection** of that type, still inside their groups.
  A device with two RDP connections shows two rows (the address shows the port). Groups with
  none of that type are hidden. If no device has one, the list says _No connections of this
  type_.
- **One click opens the tab** straight away, with no menu. The same rules apply as in the menu
  (for example, viewers can't open sessions, and a connection without a credential can't be
  opened); such rows are greyed out and the reason shows on hover. The pencil on a row opens
  Edit device.
- The dot on a row is **that one service's** status from the status checks
  ([ALERTS.md](ALERTS.md)): green up, red down, grey not checked yet.
- Docker containers and Windows services (WinRM) are only listed under **Devices**.
- Search and Favorites/tag filters work in every list; the search box says which list it searches.
- The chosen button is saved for your account.

## Pin and auto-hide

- **Pinned** (the default, also for existing users): the list is docked next to the tabs as
  before and can still be resized by dragging its right edge.
- **Unpinned**: the list slides **over** the tabs instead of making them narrower, so remote
  screens keep their full width. It opens when the pointer is over the strip (or a strip button
  is clicked, or keyboard focus moves to the strip) and hides about **half a second** after the
  pointer has left both the strip and the list.
- It does **not** hide while you are typing in the search box, while a menu or the _New group_
  form is open, or while a mouse button is still held (for example while selecting text). **Esc** hides it and puts focus back on the strip.
- The header **Devices** (☰) button still hides the list and the strip completely.

## Saved per user

Collapsed groups, the chosen list and the pin are saved in your server-side preferences (like
the theme and the list width), so they are the same after a reload and in other browsers. No
database migration is needed: preferences are one JSON document per user, and older documents
get the defaults (Devices, pinned, nothing collapsed).
