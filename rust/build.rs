fn main() {
    println!("cargo:rerun-if-changed=icon.ico");
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("icon.ico").set("ProductName", "Global Usage Tracker").set("FileDescription", "Global Usage Tracker");
        res.compile().expect("could not add the icon");
    }
}
