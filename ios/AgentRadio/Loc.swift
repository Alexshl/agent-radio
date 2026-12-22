import Foundation

/// A UI string for code outside views (notices, notes, state texts): the key is looked up in Localizable.strings
/// (and Localizable.stringsdict for plurals); `args` fill the format, plural rules follow `locale`.
func tr(_ key: String, _ args: CVarArg..., bundle: Bundle = .main, locale: Locale = .current) -> String {
    let format = bundle.localizedString(forKey: key, value: nil, table: nil)
    return args.isEmpty ? format : String(format: format, locale: locale, arguments: args)
}
